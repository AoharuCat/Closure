import { requireCurrentMainFrame } from '../security/guardedIpc';
export { requireCurrentMainFrame } from '../security/guardedIpc';
import type { IpcMainInvokeEvent } from 'electron';
import { getSenderWatchedProjectAssociation, getSenderWatchedProjectDir } from './projectIpc';
import { assertSafePath, assertWithinProject } from './pathGuard';

/** Resolve authority from the live sender association before constructing a project host. */
export function authorizedNativeProject(
  event: IpcMainInvokeEvent | undefined,
  requestedProject: unknown,
): string {
  requireCurrentMainFrame(event);
  if (typeof requestedProject !== 'string' || requestedProject.trim().length === 0) {
    throw new Error('native IPC: project-invalid');
  }
  const senderId = event.sender.id;
  const trustedProject =
    typeof senderId === 'number' && Number.isSafeInteger(senderId)
      ? getSenderWatchedProjectDir(senderId)
      : undefined;
  if (trustedProject === undefined) throw new Error('native IPC: project-unassociated');
  assertSafePath(trustedProject);
  // Both directions require the same canonical project, rather than an arbitrary allowed child.
  try {
    assertWithinProject(trustedProject, requestedProject);
    assertWithinProject(requestedProject, trustedProject);
  } catch {
    throw new Error('native IPC: project-mismatch');
  }
  return trustedProject;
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
): CapturedNativeProjectAuthorization {
  requireCurrentMainFrame(event);
  const projectPath = authorizedNativeProject(event, requestedProject);
  const sender = event.sender;
  const frame = event.senderFrame;
  const association = getSenderWatchedProjectAssociation(sender.id);
  if (association === undefined || association.sender !== sender) {
    throw new Error('native IPC: project-unassociated');
  }
  return Object.freeze({
    projectPath,
    assertCurrent(): void {
      requireCurrentMainFrame(event);
      if (
        event.sender !== sender ||
        event.senderFrame !== frame ||
        getSenderWatchedProjectAssociation(sender.id) !== association
      ) {
        throw new Error('native IPC: project-association-changed');
      }
      authorizedNativeProject(event, projectPath);
    },
  });
}
