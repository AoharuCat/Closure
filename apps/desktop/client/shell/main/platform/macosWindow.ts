/**
 * macOS BrowserWindow chrome options, fullscreen IPC synchronization,
 * native menu action dispatch, and `before-input-event` shortcut passthrough.
 */
import type { BrowserWindow, BrowserWindowConstructorOptions, Input } from 'electron';

export const WINDOW_FULLSCREEN_CHANGED_CHANNEL = 'window:full-screen-changed';
export const APP_MENU_ACTION_CHANNEL = 'app:menu-action';

export type AppMenuAction = 'open-settings' | 'open-help' | 'undo' | 'redo';

export type MacosWindowChromeOptions =
  | {
      readonly frame: true;
      readonly titleBarStyle: 'hiddenInset';
      readonly trafficLightPosition: { readonly x: 14; readonly y: 13 };
    }
  | {
      readonly frame: false;
    };

export type FullScreenSyncWindowLike = Pick<
  BrowserWindow,
  'isDestroyed' | 'on' | 'removeListener'
> & {
  readonly webContents?: {
    isDestroyed?: () => boolean;
    send?: (channel: string, ...args: unknown[]) => void;
  };
};

export type MenuActionWindowLike = Pick<BrowserWindow, 'isDestroyed'> & {
  isMinimized?: () => boolean;
  restore?: () => void;
  show?: () => void;
  focus?: () => void;
  readonly webContents?: {
    isDestroyed?: () => boolean;
    isLoading?: () => boolean;
    once?: (event: 'did-finish-load', listener: () => void) => void;
    send?: (channel: string, ...args: unknown[]) => void;
  };
};

export type BeforeInputShortcutLike = Pick<Input, 'control' | 'meta' | 'key'> & {
  readonly shift?: boolean;
  readonly alt?: boolean;
  readonly type?: string;
};

export interface AppMenuActionDispatcherOptions {
  readonly getMainWindow: () => BrowserWindow | null;
  readonly createWindow: () => void;
  readonly canRecreateWindow: () => boolean;
  readonly focusApp?: () => void;
}

const MACOS_RENDERER_CMD_KEYS = new Set(['n', 'w', 't']);
const LEGACY_PASSTHROUGH_KEYS = new Set(['Tab', 'n', 'w', 't']);

/**
 * Resolve BrowserWindow titlebar / chrome options by platform:
 * - `darwin`: native traffic lights via `titleBarStyle: 'hiddenInset'` positioned at `{ x: 14, y: 13 }`.
 * - Non-`darwin` (Windows / Linux): `{ frame: false }` (zero regression).
 */
export function resolveMacosWindowChromeOptions(
  platform: NodeJS.Platform = process.platform,
): MacosWindowChromeOptions & Partial<BrowserWindowConstructorOptions> {
  if (platform === 'darwin') {
    return {
      frame: true,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 14, y: 13 },
    };
  }
  return { frame: false };
}

/**
 * Forward macOS native fullscreen transitions (`enter-full-screen` / `leave-full-screen`)
 * to the main window renderer via `window:full-screen-changed`.
 * No-op on non-macOS platforms.
 */
export function attachMacosFullScreenSync(
  win: FullScreenSyncWindowLike,
  platform: NodeJS.Platform = process.platform,
): () => void {
  if (platform !== 'darwin' || typeof win?.on !== 'function') {
    return () => {};
  }

  const sendState = (isFullScreen: boolean): void => {
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
    const wc = win.webContents;
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
    wc.send?.(WINDOW_FULLSCREEN_CHANGED_CHANNEL, isFullScreen);
  };

  const onEnter = (): void => sendState(true);
  const onLeave = (): void => sendState(false);

  win.on('enter-full-screen', onEnter);
  win.on('leave-full-screen', onLeave);

  return () => {
    if (typeof win.removeListener === 'function') {
      win.removeListener('enter-full-screen', onEnter);
      win.removeListener('leave-full-screen', onLeave);
    }
  };
}

/**
 * Safely dispatch a native macOS application menu action to the main window renderer.
 */
export function dispatchAppMenuAction(
  win: MenuActionWindowLike | null | undefined,
  action: AppMenuAction,
): void {
  if (!win) return;
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
  const wc = win.webContents;
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
  wc.send?.(APP_MENU_ACTION_CHANNEL, action);
}

/**
 * Dispatch a menu action to the main window, recreating it first on macOS when
 * the app is Dock-resident (`mainWindow === null`) for `open-settings` / `open-help`
 * and delivering the action after `did-finish-load`.
 */
export function dispatchAppMenuActionOrRestoreWindow(
  action: AppMenuAction,
  options: AppMenuActionDispatcherOptions,
): void {
  const existing = options.getMainWindow() as MenuActionWindowLike | null;
  if (existing && !(typeof existing.isDestroyed === 'function' && existing.isDestroyed())) {
    if (action === 'open-settings' || action === 'open-help') {
      if (typeof existing.isMinimized === 'function' && existing.isMinimized())
        existing.restore?.();
      existing.show?.();
      existing.focus?.();
      options.focusApp?.();
    }
    dispatchAppMenuAction(existing, action);
    return;
  }

  if ((action !== 'open-settings' && action !== 'open-help') || !options.canRecreateWindow()) {
    return;
  }

  options.createWindow();
  options.focusApp?.();
  const created = options.getMainWindow() as MenuActionWindowLike | null;
  if (!created || (typeof created.isDestroyed === 'function' && created.isDestroyed())) return;
  const wc = created.webContents;
  if (wc && typeof wc.once === 'function') {
    wc.once('did-finish-load', () => {
      dispatchAppMenuAction(created, action);
    });
    return;
  }
  dispatchAppMenuAction(created, action);
}

/** Build shared application-menu callbacks for `appMenu.ts` with Dock-resident restore support. */
export function createAppMenuCallbacks(options: AppMenuActionDispatcherOptions) {
  return {
    onOpenSettings: () => dispatchAppMenuActionOrRestoreWindow('open-settings', options),
    onOpenHelp: () => dispatchAppMenuActionOrRestoreWindow('open-help', options),
    onMenuEditAction: (action: 'undo' | 'redo') =>
      dispatchAppMenuAction(options.getMainWindow(), action),
    getMainWindow: options.getMainWindow,
  };
}

/**
 * Attach `before-input-event` shortcut filtering so macOS renderer shortcuts pass
 * through to DOM `keydown` while non-darwin preserves legacy behavior.
 */
export function attachBeforeInputShortcutGuard(
  win: {
    webContents?: {
      on?: (
        event: 'before-input-event',
        listener: (event: { preventDefault: () => void }, input: BeforeInputShortcutLike) => void,
      ) => void;
    };
  },
  platform: NodeJS.Platform = process.platform,
): void {
  win.webContents?.on?.('before-input-event', (event, input) => {
    if (shouldAllowRendererShortcutInBeforeInput(input, platform)) return;
    if ((input.control || input.meta) && LEGACY_PASSTHROUGH_KEYS.has(input.key)) {
      event.preventDefault();
    }
  });
}

/**
 * Determine whether `before-input-event` MUST let a keyboard shortcut pass through
 * to the renderer DOM (`keydown`) without calling `event.preventDefault()`.
 *
 * On macOS (`darwin`), calling `event.preventDefault()` inside `before-input-event`
 * swallows `Cmd+N`, `Cmd+W`, `Cmd+Shift+T`, and `Ctrl+Tab` so the renderer never
 * receives `keydown`. Returning `true` allows those shortcuts straight to the renderer.
 * On non-`darwin`, returns `false` to preserve legacy Windows/Linux behavior.
 */
export function shouldAllowRendererShortcutInBeforeInput(
  input: BeforeInputShortcutLike,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') {
    return false;
  }
  const key = typeof input.key === 'string' ? input.key : '';
  if (!key) return false;

  if (key === 'Tab' && (input.control || input.meta) && !input.alt) {
    return true;
  }
  if (
    input.meta &&
    !input.control &&
    !input.alt &&
    MACOS_RENDERER_CMD_KEYS.has(key.toLowerCase())
  ) {
    return true;
  }
  return false;
}
