/**
 * macOS Electron application lifecycle controller & opaque window background helper.
 *
 * Isolates all macOS-specific quit-intent, Dock activation, second-instance window
 * reconstruction, and dark-mode opaque background logic from `main/index.ts` so
 * hot-file diffs remain minimal and every macOS path is 100% unit-testable on any OS.
 */

import {
  OPAQUE_WINDOW_BACKGROUND_DARK,
  OPAQUE_WINDOW_BACKGROUND_LIGHT,
} from '@closure/shell-core/windowMaterial';

export const MACOS_DARK_OPAQUE_BACKGROUND = OPAQUE_WINDOW_BACKGROUND_DARK;
export const LIGHT_OPAQUE_BACKGROUND = OPAQUE_WINDOW_BACKGROUND_LIGHT;

export type LifecycleWindowLike = {
  isDestroyed?: () => boolean;
  isMinimized?: () => boolean;
  restore?: () => void;
  show?: () => void;
  focus?: () => void;
  setSkipTaskbar?: (skip: boolean) => void;
};

export interface HandleWindowClosedOptions {
  readonly platform?: NodeJS.Platform;
  readonly isShutdownStarted: () => boolean;
  readonly requestQuit: () => void;
}

export type HandleWindowClosedOutcome =
  'quit-requested' | 'stay-in-dock' | 'shutdown-already-started';

export interface HandleActivateOptions {
  readonly platform?: NodeJS.Platform;
  readonly isShutdownStarted: () => boolean;
  readonly isBackgroundOrSmoke: boolean;
  readonly getMainWindow: () => LifecycleWindowLike | null;
  readonly getAllWindowCount: () => number;
  readonly createWindow: () => void;
  readonly focusApp?: () => void;
}

export interface HandleSecondInstanceOptions {
  readonly platform?: NodeJS.Platform;
  readonly isShutdownStarted: () => boolean;
  readonly isBackgroundOrSmoke: boolean;
  readonly getMainWindow: () => LifecycleWindowLike | null;
  readonly createWindow?: () => void;
  readonly focusApp?: () => void;
}

export type WindowActivationOutcome = 'ignored' | 'focused' | 'created';

export interface MacosLifecycleController {
  isQuitting(): boolean;
  markBeforeQuit(): void;
  cancelQuitIntent(): void;
  handleWindowClosed(options: HandleWindowClosedOptions): HandleWindowClosedOutcome;
  handleActivate(options: HandleActivateOptions): WindowActivationOutcome;
  handleSecondInstance(options: HandleSecondInstanceOptions): WindowActivationOutcome;
}

function isWindowAlive(win: LifecycleWindowLike | null | undefined): win is LifecycleWindowLike {
  if (!win) return false;
  return typeof win.isDestroyed === 'function' ? !win.isDestroyed() : true;
}

function restoreAndFocusWindow(
  win: LifecycleWindowLike,
  focusApp?: () => void,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'darwin') {
    win.setSkipTaskbar?.(false);
  }
  if (typeof win.isMinimized === 'function' && win.isMinimized()) {
    win.restore?.();
  }
  win.show?.();
  win.focus?.();
  focusApp?.();
}

/**
 * Resolve the opaque window background color when switching away from native
 * transparency (`vibrancy` / `mica` / `acrylic`) to `simulated` or `none`.
 * Prevents a white flash in macOS dark mode.
 */
export function resolveOpaqueWindowBackground(isDark: boolean): string {
  return isDark ? MACOS_DARK_OPAQUE_BACKGROUND : LIGHT_OPAQUE_BACKGROUND;
}

/**
 * Coordinates macOS quit intent (`Cmd+Q` vs red traffic-light close), Dock
 * re-activation, and second-instance window reconstruction.
 */
export function createMacosLifecycleController(): MacosLifecycleController {
  let quitting = false;

  return {
    isQuitting(): boolean {
      return quitting;
    },

    markBeforeQuit(): void {
      quitting = true;
    },

    cancelQuitIntent(): void {
      quitting = false;
    },

    handleWindowClosed(options: HandleWindowClosedOptions): HandleWindowClosedOutcome {
      const platform = options.platform ?? process.platform;
      if (options.isShutdownStarted()) {
        return 'shutdown-already-started';
      }
      if (platform === 'darwin') {
        if (quitting) {
          options.requestQuit();
          return 'quit-requested';
        }
        return 'stay-in-dock';
      }
      options.requestQuit();
      return 'quit-requested';
    },

    handleActivate(options: HandleActivateOptions): WindowActivationOutcome {
      if (options.isShutdownStarted() || options.isBackgroundOrSmoke) {
        return 'ignored';
      }
      const win = options.getMainWindow();
      if (isWindowAlive(win)) {
        restoreAndFocusWindow(win, options.focusApp, options.platform ?? process.platform);
        return 'focused';
      }
      if (quitting) {
        return 'ignored';
      }
      if (options.getAllWindowCount() === 0) {
        options.createWindow();
        options.focusApp?.();
        return 'created';
      }
      return 'ignored';
    },

    handleSecondInstance(options: HandleSecondInstanceOptions): WindowActivationOutcome {
      if (options.isShutdownStarted() || options.isBackgroundOrSmoke) {
        return 'ignored';
      }
      const win = options.getMainWindow();
      if (isWindowAlive(win)) {
        restoreAndFocusWindow(win, options.focusApp, options.platform ?? process.platform);
        return 'focused';
      }
      const platform = options.platform ?? process.platform;
      if (platform === 'darwin' && !quitting && typeof options.createWindow === 'function') {
        options.createWindow();
        options.focusApp?.();
        return 'created';
      }
      return 'ignored';
    },
  };
}
