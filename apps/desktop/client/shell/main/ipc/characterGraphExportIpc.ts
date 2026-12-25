import { BrowserWindow, dialog } from 'electron';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { defineDomainAction } from '../security/domainAction';
import { assertNotManagedProjectDocument } from '@closure/storage-engine/ipc/managedProjectDocument';
import {
  assertExternalSaveDialogPath,
  assertNotInternalProjectMetadataPath,
} from '@closure/shell-core/core/pathGuard';
import { ensureSaveDialogExtension } from '@closure/shell-core/ipc/linuxDialogFilters';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';

/** Installation proposal: one confirmed JSON export, never a renderer-supplied path or path grant. */
export function registerCharacterGraphExportIpc(): void {
  defineDomainAction<[unknown], 'saved' | 'cancelled'>({
    channel: 'character-graph:save-export',
    frame: 'main',
    auth: 'frame-only',
    sandboxWrite: 'allow',
    idempotent: false,
    assertSender: (event) => {
      if (
        !event?.sender ||
        event.sender.isDestroyed?.() ||
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        throw new Error('character-graph-export:untrusted-frame');
      }
    },
    handler: async ({ event }, contents: unknown): Promise<'saved' | 'cancelled'> => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window.isDestroyed())
        throw new Error('character-graph-export:window-unavailable');
      if (typeof contents !== 'string') throw new Error('character-graph-export:invalid-contents');
      const result = await dialog.showSaveDialog(window, {
        defaultPath: 'character-relationships.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
        properties: ['showOverwriteConfirmation'],
      });
      if (result.canceled || !result.filePath) return 'cancelled';
      if (window.isDestroyed() || event.sender.isDestroyed())
        throw new Error('character-graph-export:window-unavailable');
      assertNotManagedProjectDocument(result.filePath);
      const targetPath = ensureSaveDialogExtension(result.filePath, 'json');
      assertNotManagedProjectDocument(targetPath);
      const safeFilePath = assertExternalSaveDialogPath(targetPath, {
        allowedExtensions: ['.json'],
      });
      assertNotInternalProjectMetadataPath(safeFilePath);
      assertNotShowcaseSandboxWrite(safeFilePath);
      atomicWriteFileSync(safeFilePath, contents, 'utf-8');
      return 'saved';
    },
  });
}
