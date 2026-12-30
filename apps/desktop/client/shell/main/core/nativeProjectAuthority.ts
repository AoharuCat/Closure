import {
  captureCurrentMainFrame,
  requireCurrentMainFrame,
  type CapturedMainFrame,
} from '../security/guardedIpc';
export {
  captureCurrentMainFrame,
  requireCurrentMainFrame,
  type CapturedMainFrame,
} from '../security/guardedIpc';
import type { IpcMainInvokeEvent } from 'electron';
import {
  getSenderWatchedProjectAssociation,
  getSenderWatchedProjectDir,
} from '@closure/shell-core/core/watchedProjectRegistry';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';

function resolveAuthorizedProjectForSender(
  sender: IpcMainInvokeEvent['sender'],
  requestedProject: unknown,
): string {
  if (typeof requestedProject !== 'string' || requestedProject.trim().length === 0) {
    throw new Error('native IPC: project-invalid');
  }
  const senderId = sender.id;
  const trustedProject =
    typeof senderId === 'number' && Number.isSafeInteger(senderId)
      ? getSenderWatchedProjectDir(senderId)
      : undefined;
  if (trustedProject === undefined) throw new Error('native IPC: project-unassociated');
  assertSafePath(trustedProject);
  try {
    assertWithinProject(trustedProject, requestedProject);
    assertWithinProject(requestedProject, trustedProject);
  } catch {
    throw new Error('native IPC: project-mismatch');
  }
  return trustedProject;
}

/** Resolve authority from the live sender association before constructing a project host. */
export function authorizedNativeProject(
  event: IpcMainInvokeEvent | undefined,
  requestedProject: unknown,
): string {
  requireCurrentMainFrame(event);
  return resolveAuthorizedProjectForSender(event.sender, requestedProject);
}

/** Sender/watch evidence only; this does not grant permission to write. */
export interface CapturedNativeProjectAuthorization {
  readonly projectPath: string;
  assertCurrent(): void;
}

/** Capture synchronously before waiting; every later mutation boundary must recheck. */
export function captureAuthorizedNativeProject(
  event: IpcMainInvokeEvent | undefined,
  requestedProject: unknown,
  preCapturedFrame?: CapturedMainFrame,
): CapturedNativeProjectAuthorization {
  const capturedFrame = preCapturedFrame ?? captureCurrentMainFrame(event);
  if (preCapturedFrame) capturedFrame.assertCurrent();
  const sender = capturedFrame.sender as IpcMainInvokeEvent['sender'];
  if (!sender || (event && event.sender !== sender)) {
    throw new Error('native IPC: untrusted-frame');
  }
  const projectPath = resolveAuthorizedProjectForSender(sender, requestedProject);
  const association = getSenderWatchedProjectAssociation(sender.id);
  if (association === undefined || association.sender !== sender) {
    throw new Error('native IPC: project-unassociated');
  }
  return Object.freeze({
    projectPath,
    assertCurrent(): void {
      capturedFrame.assertCurrent();
      if (
        (event && event.sender !== sender) ||
        getSenderWatchedProjectAssociation(sender.id) !== association
      ) {
        throw new Error('native IPC: project-association-changed');
      }
      resolveAuthorizedProjectForSender(sender, projectPath);
    },
  });
}
