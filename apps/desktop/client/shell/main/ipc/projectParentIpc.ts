import type { IpcMainInvokeEvent } from 'electron';
import { showOpenDialogForEvent } from '../platform/macosDialog';
import { createDomainActionRegistrar } from '../security/domainAction';
import { getProjectsRoot } from '@closure/shell-core/core/pathGuard';
import {
  issueCreateProjectParentGrant,
  validateNewProjectParent,
  validateProjectParentDirectory,
} from './projectParentPolicy';

async function openDirectoryDialog(
  event: IpcMainInvokeEvent,
  defaultPath: string,
): Promise<string | null> {
  const result = await showOpenDialogForEvent(event, {
    defaultPath,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
}

/** Legacy `project:pick-directory` picker: dialog + root/system/Closure-data interception only. */
export async function pickExistingProjectDirectory(
  event: IpcMainInvokeEvent,
  defaultPath: string,
): Promise<string | null> {
  const picked = await openDirectoryDialog(event, defaultPath);
  if (picked === null) return null;
  const check = validateProjectParentDirectory(picked);
  if (!check.ok) throw new Error(check.reason);
  return check.dir;
}

/**
 * New-project-only parent picker. Issues a sender-bound, short-lived transient grant for
 * the chosen parent; never widens writableProjectRoots or issues a bootstrap grant.
 */
export function registerProjectParentIpc(): void {
  const registrar = createDomainActionRegistrar({ frame: 'main' });
  registrar.action<[], string | null>({
    channel: 'project:pick-project-parent',
    auth: 'frame-only',
    handler: async ({ event }) => {
      const picked = await openDirectoryDialog(event, getProjectsRoot());
      if (picked === null) return null;
      const check = validateNewProjectParent(picked);
      if (!check.ok) throw new Error(check.reason);
      issueCreateProjectParentGrant(event.sender?.id, check.dir);
      return check.dir;
    },
  });
}
