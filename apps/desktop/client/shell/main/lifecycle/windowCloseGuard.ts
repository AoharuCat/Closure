export interface CloseGuardWebContentsLike {
  readonly mainFrame?: unknown;
  isDestroyed(): boolean;
  isCrashed?: () => boolean;
  send(channel: string, ...args: unknown[]): void;
  on(event: 'render-process-gone', listener: (...args: unknown[]) => void): void;
}

export interface CloseGuardWindowLike {
  readonly webContents: CloseGuardWebContentsLike;
  isDestroyed(): boolean;
  close(): void;
  on(event: 'close', listener: (e: { preventDefault(): void }) => void): void;
  on(event: 'closed', listener: () => void): void;
}

export type CloseGuardIpcChannel =
  | 'app:close-confirmed'
  | 'app:close-guard-ack'
  | 'app:close-cancelled';

export interface CloseGuardIpcLike {
  on(
    channel: CloseGuardIpcChannel,
    listener: (event: { sender: unknown; senderFrame?: unknown }) => void,
  ): void;
  removeListener(
    channel: CloseGuardIpcChannel,
    listener: (event: { sender: unknown; senderFrame?: unknown }) => void,
  ): void;
}

export const DEFAULT_WINDOW_CLOSE_CONFIRM_TIMEOUT_MS = 4_000;

/**
 * Guard main-window close with unsaved-work renderer confirmation while separating
 * crashed/unresponsive renderers from live confirmation / user-cancelled close flows.
 */
export function attachWindowCloseGuard(
  win: CloseGuardWindowLike,
  ipc: CloseGuardIpcLike,
  options?: {
    timeoutMs?: number;
    onClosed?: () => void;
    onTimeout?: () => void;
    onCloseCancelled?: () => void;
    getBeforeClosePayload?: () =>
      | { hasActiveDecon?: boolean; activeWorkQuitConfirmed?: boolean }
      | undefined;
  },
): void {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WINDOW_CLOSE_CONFIRM_TIMEOUT_MS;
  let forceClose = false;
  let awaitingConfirm = false;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;

  const clearConfirmTimer = () => {
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
  };
  const triggerForceClose = () => {
    clearConfirmTimer();
    awaitingConfirm = false;
    forceClose = true;
    if (!win.isDestroyed()) win.close();
  };
  const isMainFrameEvent = (event: { sender: unknown; senderFrame?: unknown }): boolean => {
    const wc = win.webContents;
    const frame = event.senderFrame as { isDestroyed?: () => boolean } | null | undefined;
    return (
      event.sender === wc &&
      !wc.isDestroyed() &&
      Boolean(frame) &&
      frame === wc.mainFrame &&
      !(typeof frame?.isDestroyed === 'function' && frame.isDestroyed())
    );
  };

  win.webContents.on('render-process-gone', () => {
    forceClose = true;
    if (awaitingConfirm) triggerForceClose();
  });

  win.on('close', (e) => {
    const wc = win.webContents;
    if (forceClose || wc.isDestroyed() || (typeof wc.isCrashed === 'function' && wc.isCrashed())) {
      clearConfirmTimer();
      awaitingConfirm = false;
      return;
    }
    e.preventDefault();
    if (awaitingConfirm) return;
    awaitingConfirm = true;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      options?.onTimeout?.();
      triggerForceClose();
    }, timeoutMs);
    try {
      const payload = options?.getBeforeClosePayload?.();
      if (payload !== undefined) wc.send('app:before-close', payload);
      else wc.send('app:before-close');
    } catch {
      triggerForceClose();
    }
  });

  const onCloseGuardAck = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (isMainFrameEvent(event)) clearConfirmTimer();
  };
  const onCloseCancelled = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (!isMainFrameEvent(event)) return;
    clearConfirmTimer();
    awaitingConfirm = false;
    options?.onCloseCancelled?.();
  };
  const onCloseConfirmed = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (isMainFrameEvent(event)) triggerForceClose();
  };

  ipc.on('app:close-guard-ack', onCloseGuardAck);
  ipc.on('app:close-cancelled', onCloseCancelled);
  ipc.on('app:close-confirmed', onCloseConfirmed);
  win.on('closed', () => {
    clearConfirmTimer();
    awaitingConfirm = false;
    ipc.removeListener('app:close-guard-ack', onCloseGuardAck);
    ipc.removeListener('app:close-cancelled', onCloseCancelled);
    ipc.removeListener('app:close-confirmed', onCloseConfirmed);
    options?.onClosed?.();
  });
}
