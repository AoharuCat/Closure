import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createSceneAuthorCapture } from '../ipc/sceneAuthorContext';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import { acquireAtlasMainFeaturePort, type AtlasMainFeaturePortLease } from './registration';

/** Capture before entering the field FIFO; the final guard and effect are synchronous. */
export async function captureLocationCardAdmission(
  event: IpcMainInvokeEvent,
  projectPath: string,
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
) {
  const window = getMainWindow();
  const authorization = captureAuthorizedNativeProject(event, projectPath);
  const document = createSceneAuthorCapture(getMainWindow, rendererDocumentUrl)(
    event,
    authorization.projectPath,
  );
  let lease: AtlasMainFeaturePortLease | undefined;
  const assertCurrent = (): void => {
    document.signal.throwIfAborted();
    if (
      !window ||
      window.isDestroyed() ||
      getMainWindow() !== window ||
      window.webContents !== event.sender
    )
      throw new Error('atlas:window-replaced');
    authorization.assertCurrent();
    assertProjectRestoreAdmissionOpen(authorization.projectPath);
    lease?.assertCurrent();
  };
  try {
    assertCurrent();
    await document.assertCurrent();
    lease = await acquireAtlasMainFeaturePort(event, authorization.projectPath);
    assertCurrent();
    await document.assertCurrent();
    const retained = lease;
    return {
      projectPath: authorization.projectPath,
      native: retained.native,
      signal: AbortSignal.any([document.signal, retained.signal]),
      assertCurrent,
      dispose() {
        retained.dispose();
        document.dispose();
      },
    };
  } catch (error) {
    lease?.dispose();
    document.dispose();
    throw error;
  }
}
