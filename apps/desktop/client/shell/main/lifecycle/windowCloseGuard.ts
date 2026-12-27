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
  'app:close-confirmed' | 'app:close-guard-ack' | 'app:close-cancelled';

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

export interface RendererCrashDetailsLike {
  readonly reason?: string;
  readonly exitCode?: number;
}

export const DEFAULT_WINDOW_CLOSE_CONFIRM_TIMEOUT_MS = 4_000;
export const DEFAULT_RENDERER_CRASH_MAX_RELOADS = 2;
export const DEFAULT_RENDERER_CRASH_WINDOW_MS = 60_000;

function isWebContentsMainFrameLive(wc: CloseGuardWebContentsLike): boolean {
  if (wc.isDestroyed()) return false;
  try {
    const frame = wc.mainFrame as { isDestroyed?: () => boolean } | null | undefined;
    return Boolean(frame) && !(typeof frame?.isDestroyed === 'function' && frame.isDestroyed());
  } catch {
    return false;
  }
}

/**
 * Bounded sliding-window controller for automatic main-window reloads after
 * non-clean `render-process-gone` crashes (prevents infinite crash-reload loops).
 */
export function createRendererCrashRecoveryController(options?: {
  maxReloads?: number;
  windowMs?: number;
  now?: () => number;
}) {
  const maxReloads = options?.maxReloads ?? DEFAULT_RENDERER_CRASH_MAX_RELOADS;
  const windowMs = options?.windowMs ?? DEFAULT_RENDERER_CRASH_WINDOW_MS;
  const now = options?.now ?? Date.now;
  let reloadTimestamps: number[] = [];

  return {
    shouldReload(
      details?: RendererCrashDetailsLike,
      ctx?: { isShuttingDown?: boolean },
    ): { readonly reload: boolean; readonly attempt: number; readonly reason: string } {
      const reason =
        typeof details?.reason === 'string' && details.reason ? details.reason : 'unknown';
      if (ctx?.isShuttingDown || reason === 'clean-exit') {
        return { reload: false, attempt: 0, reason };
      }
      const ts = now();
      reloadTimestamps = reloadTimestamps.filter((t) => ts - t <= windowMs);
      if (reloadTimestamps.length >= maxReloads) {
        return { reload: false, attempt: reloadTimestamps.length, reason };
      }
      reloadTimestamps.push(ts);
      return { reload: true, attempt: reloadTimestamps.length, reason };
    },
    reset(): void {
      reloadTimestamps = [];
    },
  };
}

export interface CloseGuardLoggerLike {
  warn(objOrMsg: unknown, msg?: string): void;
  error(objOrMsg: unknown, msg?: string): void;
}

export interface MainShellWindowCloseHooks {
  readonly trayManager: {
    isActiveWorkQuitConfirmed(): boolean;
    cancelExplicitQuit(): void;
    requestExplicitQuit(): void;
  };
  readonly macosLifecycle: {
    cancelQuitIntent(): void;
    handleWindowClosed(args: { isShutdownStarted: () => boolean; requestQuit: () => void }): void;
  };
  readonly hasActiveDecon: () => boolean;
  readonly isShuttingDown: () => boolean;
  readonly reloadRenderer: () => void | Promise<void>;
  readonly requestAppQuit: () => void;
  readonly onClosed?: () => void;
}

/**
 * Guard main-window close with unsaved-work renderer confirmation while separating
 * crashed/unresponsive renderers from live confirmation / user-cancelled close flows.
 */
export function attachWindowCloseGuard(
  win: CloseGuardWindowLike,
  ipc: CloseGuardIpcLike,
  options?: {
    timeoutMs?: number;
    logger?: CloseGuardLoggerLike;
    mainShell?: MainShellWindowCloseHooks;
    onClosed?: () => void;
    onTimeout?: () => void;
    onCloseCancelled?: () => void;
    /** Return `true` when handling a non-clean crash via safe reload so close guard stays armed. */
    onRenderProcessGone?: (details?: RendererCrashDetailsLike) => boolean;
    /** Bounded auto-reload handler for non-clean `render-process-gone` crashes. */
    crashRecovery?: {
      maxReloads?: number;
      windowMs?: number;
      reloadDelayMs?: number;
      now?: () => number;
      isShuttingDown?: () => boolean;
      reload: () => void | Promise<void>;
      onReloadScheduled?: (info: {
        readonly attempt: number;
        readonly reason: string;
        readonly exitCode?: number;
      }) => void;
      onReloadExhausted?: (info: {
        readonly attempt: number;
        readonly reason: string;
        readonly exitCode?: number;
      }) => void;
    };
    getBeforeClosePayload?: () =>
      | { hasActiveDecon?: boolean; activeWorkQuitConfirmed?: boolean }
      | undefined;
  },
): void {
  const shell = options?.mainShell;
  const logger = options?.logger;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WINDOW_CLOSE_CONFIRM_TIMEOUT_MS;
  const crashRecovery =
    options?.crashRecovery ??
    (shell
      ? {
          isShuttingDown: shell.isShuttingDown,
          reload: shell.reloadRenderer,
          onReloadScheduled: (info: {
            readonly attempt: number;
            readonly reason: string;
            readonly exitCode?: number;
          }) => {
            logger?.warn(
              { code: 'renderer-crash-auto-reload', ...info },
              'renderer process crashed; scheduling safe main window reload',
            );
          },
          onReloadExhausted: (info: {
            readonly attempt: number;
            readonly reason: string;
            readonly exitCode?: number;
          }) => {
            logger?.error(
              { code: 'renderer-crash-reload-exhausted', ...info },
              'renderer process crashed repeatedly; closing window gracefully',
            );
            // Bypass minimize-to-tray so a permanently dead window is never hidden into the tray.
            shell.trayManager.requestExplicitQuit();
          },
        }
      : undefined);
  const onTimeout =
    options?.onTimeout ??
    (logger
      ? () => logger.warn('window close confirmation timed out after 4s; forcing close')
      : undefined);
  const getBeforeClosePayload =
    options?.getBeforeClosePayload ??
    (shell
      ? () => ({
          hasActiveDecon: shell.hasActiveDecon(),
          activeWorkQuitConfirmed: shell.trayManager.isActiveWorkQuitConfirmed(),
        })
      : undefined);
  const onCloseCancelled =
    options?.onCloseCancelled ??
    (shell
      ? () => {
          shell.macosLifecycle.cancelQuitIntent();
          shell.trayManager.cancelExplicitQuit();
        }
      : undefined);
  const onClosed =
    options?.onClosed ??
    (shell
      ? () => {
          shell.onClosed?.();
          shell.macosLifecycle.handleWindowClosed({
            isShutdownStarted: shell.isShuttingDown,
            requestQuit: shell.requestAppQuit,
          });
        }
      : undefined);
  const recovery = crashRecovery
    ? createRendererCrashRecoveryController({
        maxReloads: crashRecovery.maxReloads,
        windowMs: crashRecovery.windowMs,
        now: crashRecovery.now,
      })
    : null;
  let forceClose = false;
  let awaitingConfirm = false;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;

  const clearConfirmTimer = () => {
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
  };
  const clearReloadTimer = () => {
    if (reloadTimer !== null) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
  };
  const triggerForceClose = () => {
    clearConfirmTimer();
    clearReloadTimer();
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

  win.webContents.on('render-process-gone', (_event?: unknown, rawDetails?: unknown) => {
    const details =
      rawDetails && typeof rawDetails === 'object'
        ? (rawDetails as RendererCrashDetailsLike)
        : undefined;
    if (
      !forceClose &&
      !awaitingConfirm &&
      details?.reason !== 'clean-exit' &&
      options?.onRenderProcessGone?.(details) === true
    ) {
      return;
    }
    if (recovery && crashRecovery && !forceClose && !awaitingConfirm && !win.isDestroyed()) {
      const decision = recovery.shouldReload(details, {
        isShuttingDown: crashRecovery.isShuttingDown?.(),
      });
      if (decision.reload) {
        crashRecovery.onReloadScheduled?.({
          attempt: decision.attempt,
          reason: decision.reason,
          exitCode: details?.exitCode,
        });
        clearReloadTimer();
        const delayMs = crashRecovery.reloadDelayMs ?? 150;
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          if (!forceClose && !win.isDestroyed() && !crashRecovery.isShuttingDown?.()) {
            void Promise.resolve(crashRecovery.reload()).catch(() => {});
          }
        }, delayMs);
        return;
      }
      if (decision.reason !== 'clean-exit' && !crashRecovery.isShuttingDown?.()) {
        clearConfirmTimer();
        clearReloadTimer();
        forceClose = true;
        crashRecovery.onReloadExhausted?.({
          attempt: decision.attempt,
          reason: decision.reason,
          exitCode: details?.exitCode,
        });
        setImmediate(() => {
          if (!win.isDestroyed()) win.close();
        });
        return;
      }
    }
    forceClose = true;
    if (awaitingConfirm) triggerForceClose();
  });

  win.on('close', (e) => {
    const wc = win.webContents;
    if (forceClose || wc.isDestroyed() || (typeof wc.isCrashed === 'function' && wc.isCrashed())) {
      forceClose = true;
      clearConfirmTimer();
      clearReloadTimer();
      awaitingConfirm = false;
      return;
    }
    e.preventDefault();
    if (awaitingConfirm) return;
    if (!isWebContentsMainFrameLive(wc)) {
      triggerForceClose();
      return;
    }
    awaitingConfirm = true;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      onTimeout?.();
      triggerForceClose();
    }, timeoutMs);
    try {
      const payload = getBeforeClosePayload?.();
      if (payload !== undefined) wc.send('app:before-close', payload);
      else wc.send('app:before-close');
    } catch {
      triggerForceClose();
    }
  });

  const onCloseGuardAck = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (isMainFrameEvent(event)) clearConfirmTimer();
  };
  const onCloseCancelledHandler = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (!isMainFrameEvent(event)) return;
    clearConfirmTimer();
    awaitingConfirm = false;
    onCloseCancelled?.();
  };
  const onCloseConfirmed = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (isMainFrameEvent(event)) triggerForceClose();
  };

  ipc.on('app:close-guard-ack', onCloseGuardAck);
  ipc.on('app:close-cancelled', onCloseCancelledHandler);
  ipc.on('app:close-confirmed', onCloseConfirmed);
  win.on('closed', () => {
    clearConfirmTimer();
    clearReloadTimer();
    awaitingConfirm = false;
    ipc.removeListener('app:close-guard-ack', onCloseGuardAck);
    ipc.removeListener('app:close-cancelled', onCloseCancelledHandler);
    ipc.removeListener('app:close-confirmed', onCloseConfirmed);
    onClosed?.();
  });
}
