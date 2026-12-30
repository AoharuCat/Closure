import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  captureAuthorizedNativeProject,
  captureCurrentMainFrame,
  type CapturedMainFrame,
} from '../core/nativeProjectAuthority';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { canonicalDocumentUrl } from './rendererDocumentUrl';

export function createSceneAuthorCapture(
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
) {
  // Registration must survive a malformed renderer URL (misconfigured ELECTRON_RENDERER_URL):
  // throwing here aborts the main/index.ts registration loop and every later IPC module never
  // registers. The fallback is a parseable sentinel that no real renderer document can match,
  // so the sender check still fails closed with `untrusted-renderer`. Deliberately not
  // `about:blank` — error-page frames could match it and weaken the trust boundary.
  const trustedDocument =
    canonicalDocumentUrl(rendererDocumentUrl) ??
    'file:///scene-author-capture-unavailable/index.html';
  return function capture(event: IpcMainInvokeEvent, requestedProject: string) {
    const window = getMainWindow();
    let capturedFrame: CapturedMainFrame;
    try {
      capturedFrame = captureCurrentMainFrame(event);
    } catch {
      throw new Error('scene-plan: untrusted-renderer');
    }
    const sender = capturedFrame.sender as IpcMainInvokeEvent['sender'];
    const frame = capturedFrame.frame as NonNullable<IpcMainInvokeEvent['senderFrame']>;
    const controller = new AbortController();
    const assertSender = (): void => {
      try {
        capturedFrame.assertCurrent();
      } catch {
        throw new Error('scene-plan: untrusted-renderer');
      }
      if (
        !window ||
        window.isDestroyed() ||
        getMainWindow() !== window ||
        window.webContents !== sender ||
        event.sender !== sender ||
        canonicalDocumentUrl(frame.url) !== trustedDocument ||
        canonicalDocumentUrl(sender.getURL()) !== trustedDocument
      ) {
        throw new Error('scene-plan: untrusted-renderer');
      }
    };
    assertSender();
    const authorization = captureAuthorizedNativeProject(event, requestedProject, capturedFrame);
    const initial = resolveProjectWorkIdentity(authorization.projectPath);
    if (!initial.ok) throw new Error(`scene-plan: ${initial.errorKind}`);
    const assertCurrent = async (): Promise<void> => {
      assertSender();
      authorization.assertCurrent();
      if (controller.signal.aborted)
        throw Object.assign(new Error('Renderer document was replaced'), { name: 'AbortError' });
      const current = resolveProjectWorkIdentity(authorization.projectPath);
      if (
        !current.ok ||
        current.identity.workId !== initial.identity.workId ||
        current.identity.registryId !== initial.identity.registryId
      )
        throw new Error('scene-plan: project-identity-changed');
    };
    const destroyed = (): void => controller.abort();
    const navigation = (
      _event: Electron.Event,
      _url: string,
      isInPlace: boolean,
      isMainFrame: boolean,
    ): void => {
      if (isMainFrame && !isInPlace) controller.abort();
    };
    sender.on('did-start-navigation', navigation);
    sender.on('destroyed', destroyed);
    return {
      projectPath: authorization.projectPath,
      signal: controller.signal,
      assertCurrent,
      dispose(): void {
        sender.removeListener('did-start-navigation', navigation);
        sender.removeListener('destroyed', destroyed);
      },
    };
  };
}
