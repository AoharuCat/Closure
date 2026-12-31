import { app, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  RESEARCH_MINERU_RESOURCES_CHANNELS,
  mineruResourceActionRequestSchema,
  type MineruResourceProgressEvent,
  type MineruResourceStatus,
} from '@closure/shared-contracts';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { resolveRuntimeResourcesRoot } from '@closure/pi-runtime-host/model/devRuntimeResourcesRoot';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { MineruResourceDownloader } from '@closure/media-research/research/mineruResourceDownloader';

export interface MineruResourcesIpcService {
  getStatus(): Promise<MineruResourceStatus>;
  download(): Promise<MineruResourceStatus>;
  cancel(operationId?: string): Promise<MineruResourceStatus>;
  remove(): Promise<MineruResourceStatus>;
  pickAndImportArchive(ownerWindow?: BrowserWindow | null): Promise<MineruResourceStatus>;
  subscribeProgress(listener: (event: MineruResourceProgressEvent) => void): () => void;
}

export function registerMineruResourcesIpc(
  service: MineruResourcesIpcService,
  getMainWindow?: () => BrowserWindow | null,
): () => void {
  const domain = defineGuardedIpcDomain({
    domain: 'research',
    idempotent: false,
    syncPrecheck: true,
  });

  domain.handle(RESEARCH_MINERU_RESOURCES_CHANNELS.GET_STATUS, () => service.getStatus());

  domain.handle<[unknown]>(
    RESEARCH_MINERU_RESOURCES_CHANNELS.ACTION,
    (event: IpcMainInvokeEvent, rawInput: unknown) => {
      const parsed = mineruResourceActionRequestSchema.parse(rawInput);
      switch (parsed.action) {
        case 'download':
          return service.download();
        case 'cancel':
          return service.cancel(parsed.operationId);
        case 'remove':
          return service.remove();
        case 'pick_and_import_archive': {
          const ownerWindow =
            (event?.sender && typeof BrowserWindow.fromWebContents === 'function'
              ? BrowserWindow.fromWebContents(event.sender)
              : null) ??
            getMainWindow?.() ??
            null;
          return service.pickAndImportArchive(ownerWindow);
        }
      }
    },
  );

  const unsubscribe = service.subscribeProgress((progressEvent) => {
    const windows =
      typeof BrowserWindow.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [];
    for (const win of windows) {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send(RESEARCH_MINERU_RESOURCES_CHANNELS.PROGRESS_EVENT, progressEvent);
      }
    }
  });

  return () => {
    unsubscribe();
    domain.dispose();
  };
}

export function createProductionMineruResourceDownloader(
  onRuntimeChanged: () => Promise<void>,
  beforeRuntimeMutate?: () => Promise<void>,
): MineruResourceDownloader {
  return new MineruResourceDownloader({
    userDataRoot: app.getPath('userData'),
    appRoot: app.getAppPath(),
    resourcesRoot: resolveRuntimeResourcesRoot(),
    isPackaged: isPackagedRuntime(app),
    beforeRuntimeMutate,
    onRuntimeChanged,
  });
}
