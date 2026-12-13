/**
 * Guarded IPC registration for `visual-publish:tool-pick-path`.
 * Extracted from `visualDirectorIpc.ts` to keep the host IPC aggregator below its
 * line-count baseline while preserving strict main-frame & dialog-only verification.
 */

import {
  pickPublishToolPathInputSchema,
  type PickPublishToolPathResult,
} from '@closure/shared-contracts';
import type { OptionalLocalVisualToolManager } from '../imageStudio/optionalLocalVisualTools';
import { registerGuardedIpc } from '../security/guardedIpc';
import { expandLinuxCaseInsensitiveFilters } from './linuxDialogFilters';
import { asRecord } from './visualDirectorAuthHelpers';

export interface RegisterVisualPublishToolPickIpcDeps {
  readonly getToolManager: () => OptionalLocalVisualToolManager;
  readonly getToolsRootDir: () => string;
  readonly openNativeDialog: (
    event: Electron.IpcMainInvokeEvent,
    dialogOptions: Electron.OpenDialogOptions,
  ) => Promise<Electron.OpenDialogReturnValue> | null;
  readonly platform?: NodeJS.Platform;
}

export function registerVisualPublishToolPickIpc(
  deps: RegisterVisualPublishToolPickIpcDeps,
): () => void {
  return registerGuardedIpc<[unknown?], PickPublishToolPathResult>(
    'visual-publish:tool-pick-path',
    {
      frame: 'main',
      handler: async (event, raw) => {
        const input = pickPublishToolPathInputSchema.parse(
          typeof raw === 'string' ? { toolId: raw } : asRecord(raw),
        );
        const toolsRootDir = deps.getToolsRootDir();
        const manager = deps.getToolManager();
        const effectivePlatform = deps.platform ?? process.platform;
        if (input.clear === true) {
          const status = manager.clearCustomExecutablePath(
            toolsRootDir,
            input.toolId,
            effectivePlatform,
          );
          return {
            toolId: input.toolId,
            canceled: false,
            cleared: true,
            customExecutablePath: null,
            status,
          };
        }
        manager.assertToolSupportsCustomExecutable(input.toolId, effectivePlatform);
        const filters =
          effectivePlatform === 'win32'
            ? [{ name: 'Executables', extensions: ['exe'] }]
            : expandLinuxCaseInsensitiveFilters(
                [{ name: 'Executable Files', extensions: ['*'] }],
                effectivePlatform,
              );
        const dialogPromise = deps.openNativeDialog(event, {
          properties: ['openFile'],
          filters,
        });
        if (!dialogPromise) {
          const status = manager.getToolStatus(toolsRootDir, input.toolId, effectivePlatform);
          return {
            toolId: input.toolId,
            canceled: true,
            customExecutablePath: status.customExecutablePath ?? null,
            status,
          };
        }
        const result = await dialogPromise;
        if (result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0]) {
          const status = manager.getToolStatus(toolsRootDir, input.toolId, effectivePlatform);
          return {
            toolId: input.toolId,
            canceled: true,
            customExecutablePath: status.customExecutablePath ?? null,
            status,
          };
        }
        const status = manager.setVerifiedCustomExecutablePath(
          toolsRootDir,
          input.toolId,
          result.filePaths[0],
          effectivePlatform,
        );
        return {
          toolId: input.toolId,
          canceled: false,
          customExecutablePath: status.customExecutablePath ?? null,
          status,
        };
      },
    },
  );
}
