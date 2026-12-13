/**
 * macOS Desktop Integration: `powerMonitor` forwarding (`app:power-event`),
 * Dock badge/bounce helpers, window progress bar, and safe desktop notifications.
 *
 * Non-`darwin` platforms degrade gracefully to harmless no-ops for Dock APIs.
 */

import { app, Notification, powerMonitor, type BrowserWindow } from 'electron';
import type { PowerMonitorEventType } from '@closure/shared-contracts';

export const APP_POWER_EVENT_CHANNEL = 'app:power-event';

export const FORWARDED_POWER_MONITOR_EVENTS: readonly PowerMonitorEventType[] = Object.freeze([
  'suspend',
  'resume',
  'lock-screen',
  'unlock-screen',
  'shutdown',
]);

export interface PowerMonitorLike {
  on(event: string, listener: () => void): void;
  removeListener?(event: string, listener: () => void): void;
}

export interface PowerEventWindowLike {
  isDestroyed?(): boolean;
  setProgressBar?(progress: number): void;
  webContents?: {
    isDestroyed?(): boolean;
    send?(channel: string, eventType: PowerMonitorEventType): void;
  };
}

export interface AttachPowerMonitorBridgeOptions {
  readonly getMainWindow: () => PowerEventWindowLike | null;
  readonly powerMonitorApi?: PowerMonitorLike;
  readonly onEvent?: (eventType: PowerMonitorEventType) => void;
}

/**
 * Subscribes to Electron `powerMonitor` lifecycle transitions (`suspend`, `resume`,
 * `lock-screen`, `unlock-screen`, `shutdown`) and forwards them to the main window
 * renderer on `app:power-event`. Returns an idempotent detach function.
 */
export function attachPowerMonitorBridge(options: AttachPowerMonitorBridgeOptions): () => void {
  const monitor = (options.powerMonitorApi ?? powerMonitor) as PowerMonitorLike | undefined;
  if (!monitor || typeof monitor.on !== 'function') {
    return () => {};
  }

  const bound: Array<{ event: PowerMonitorEventType; listener: () => void }> = [];
  for (const eventType of FORWARDED_POWER_MONITOR_EVENTS) {
    const listener = (): void => {
      options.onEvent?.(eventType);
      const win = options.getMainWindow();
      if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
      const wc = win.webContents;
      if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
      wc.send?.(APP_POWER_EVENT_CHANNEL, eventType);
    };
    monitor.on(eventType, listener);
    bound.push({ event: eventType, listener });
  }

  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    for (const entry of bound) {
      try {
        monitor.removeListener?.(entry.event, entry.listener);
      } catch {
        // Ignore teardown errors
      }
    }
  };
}

export interface DockApiLike {
  setBadge?(text: string): void;
  bounce?(type?: 'critical' | 'informational'): number;
}

export interface DockDeps {
  readonly platform?: NodeJS.Platform;
  readonly dock?: DockApiLike | null;
}

/**
 * Sets the macOS Dock icon badge text (truncated to 16 chars, stripped of control chars).
 * Harmless no-op on non-`darwin` platforms.
 */
export function setDockBadge(text: string, deps?: DockDeps): boolean {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  const dock =
    deps?.dock !== undefined ? deps.dock : (app as unknown as { dock?: DockApiLike })?.dock;
  if (!dock || typeof dock.setBadge !== 'function') return false;
  const sanitized = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 16);
  try {
    dock.setBadge(sanitized);
    return true;
  } catch {
    return false;
  }
}

export function clearDockBadge(deps?: DockDeps): boolean {
  return setDockBadge('', deps);
}

/**
 * Bounces the macOS Dock icon for background completion or attention alerts.
 * Harmless no-op on non-`darwin` platforms.
 */
export function bounceDock(
  type: 'critical' | 'informational' = 'informational',
  deps?: DockDeps,
): number | null {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  const dock =
    deps?.dock !== undefined ? deps.dock : (app as unknown as { dock?: DockApiLike })?.dock;
  if (!dock || typeof dock.bounce !== 'function') return null;
  try {
    return dock.bounce(type);
  } catch {
    return null;
  }
}

/**
 * Updates the native window/Dock progress indicator.
 * Passing `< 0` clears the progress bar (`-1`); finite values are clamped to `[0, 1]`.
 */
export function setWindowProgress(
  win:
    | Pick<BrowserWindow, 'isDestroyed' | 'setProgressBar'>
    | PowerEventWindowLike
    | null
    | undefined,
  progress: number,
): boolean {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
  if (typeof win.setProgressBar !== 'function') return false;
  if (!Number.isFinite(progress)) return false;
  const clamped = progress < 0 ? -1 : Math.min(1, progress);
  try {
    win.setProgressBar(clamped);
    return true;
  } catch {
    return false;
  }
}

export interface DesktopNotificationOptions {
  readonly title: string;
  readonly body: string;
  readonly silent?: boolean;
}

export interface DesktopNotificationDeps {
  readonly notificationCtor?: {
    isSupported?: () => boolean;
    new (opts: { title: string; body: string; silent?: boolean }): { show(): void };
  };
}

/**
 * Displays a native OS desktop notification safely (returns `false` if unsupported or headless).
 */
export function showDesktopNotification(
  options: DesktopNotificationOptions,
  deps?: DesktopNotificationDeps,
): boolean {
  const title = options.title.trim();
  const body = options.body.trim();
  if (!title) return false;
  const Ctor =
    deps?.notificationCtor ??
    (Notification as unknown as DesktopNotificationDeps['notificationCtor']);
  if (!Ctor) return false;
  try {
    if (typeof Ctor.isSupported === 'function' && !Ctor.isSupported()) return false;
    const instance = new Ctor({
      title: title.slice(0, 120),
      body: body.slice(0, 512),
      ...(options.silent !== undefined ? { silent: options.silent } : {}),
    });
    instance.show();
    return true;
  } catch {
    return false;
  }
}
