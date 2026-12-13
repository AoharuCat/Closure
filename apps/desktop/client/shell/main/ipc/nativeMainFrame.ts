import type { IpcMainInvokeEvent } from 'electron';

/** Live main-frame association only. This does not issue write/upload/model authority. */
export function requireCurrentMainFrame(
  event: IpcMainInvokeEvent | undefined,
): asserts event is IpcMainInvokeEvent {
  const senderFrame = event?.senderFrame;
  if (
    !event?.sender ||
    event.sender.isDestroyed() ||
    !senderFrame ||
    senderFrame !== event.sender.mainFrame ||
    (typeof (senderFrame as { isDestroyed?: unknown }).isDestroyed === 'function' &&
      senderFrame.isDestroyed())
  ) {
    throw new Error('native IPC: untrusted-frame');
  }
}
