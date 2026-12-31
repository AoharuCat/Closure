import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  EMBEDDING_SETTINGS_CHANNELS,
  embeddingSettingsCommandSchema,
  GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS,
  globalMaterialRunBudgetUpdateSchema,
} from '@closure/shared-contracts/server';
import type { EmbeddingGlobalIndexCapture, EmbeddingSettings } from '../model/embeddingSettings';
import type { GlobalMaterialRunBudget } from '@closure/pi-runtime-host/model/globalMaterialRunBudget';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { canonicalDocumentUrl as documentUrl } from './rendererDocumentUrl';
import { resolveSenderWatchedProjectDirSafe } from '@closure/shell-core/core/showcaseExecutionPolicy';

export function registerEmbeddingSettingsIpc(
  service: EmbeddingSettings,
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
  captureGlobalIndex?: (event: IpcMainInvokeEvent) => EmbeddingGlobalIndexCapture | undefined,
  globalBudget?: GlobalMaterialRunBudget,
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
      throw new Error('embedding-settings/untrusted-sender');
    }
  };
  const domain = defineGuardedIpcDomain({
    domain: 'local-ml',
    idempotent: false,
    syncPrecheck: true,
    assertSender,
  });
  domain.handle(EMBEDDING_SETTINGS_CHANNELS.read, () => service.read());
  domain.handle(EMBEDDING_SETTINGS_CHANNELS.command, (event, raw: unknown) => {
    const command = embeddingSettingsCommandSchema.parse(raw);
    const projectPath = resolveSenderWatchedProjectDirSafe(event);
    // A capture is private Main state for this explicit load, never a DTO field.
    if (command.action === 'load' && captureGlobalIndex) {
      const capture = captureGlobalIndex(event);
      return projectPath === undefined
        ? service.command(command, capture)
        : service.command(command, capture, projectPath);
    }
    return projectPath === undefined
      ? service.command(command)
      : service.command(command, undefined, projectPath);
  });
  domain.handle(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.read, () => {
    if (!globalBudget) throw new Error('embedding-global-budget-unavailable');
    return globalBudget.read();
  });
  domain.handle(GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS.update, (event, raw: unknown) => {
    const input = globalMaterialRunBudgetUpdateSchema.parse(raw);
    if (!globalBudget) throw new Error('embedding-global-budget-unavailable');
    return globalBudget.update(input, () => assertSender(event));
  });
  const unsubscribe = service.subscribe((status) => {
    const window = getMainWindow();
    if (
      window &&
      !window.isDestroyed() &&
      !window.webContents.isDestroyed() &&
      trustedDocument &&
      documentUrl(window.webContents.getURL()) === trustedDocument
    )
      window.webContents.send(EMBEDDING_SETTINGS_CHANNELS.changed, status);
  });
  return () => {
    unsubscribe();
    domain.dispose();
  };
}
