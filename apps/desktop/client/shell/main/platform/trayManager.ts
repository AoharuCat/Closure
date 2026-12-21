/**
 * Cross-platform System Tray & Window Close-Behavior Manager (Windows / macOS / Linux).
 *
 * Isolates native Tray creation, 10-locale context menu updates, platform icon sizing,
 * close interception (`ask` / `minimize-to-tray` / `quit`), and shutdown cleanup behind
 * clean dependency injection so every OS branch is 100% unit-testable on any host.
 */
import {
  Menu,
  Tray,
  nativeImage,
  type MenuItemConstructorOptions,
  type NativeImage,
} from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  CLOSE_BEHAVIOR_DEFAULT,
  SHOW_TRAY_ICON_DEFAULT,
  isValidCloseRequestAction,
  normalizeCloseBehavior,
  type CloseBehavior,
  type ResolveCloseRequestInput,
  type ResolveCloseRequestResult,
  type TrayActivityPayload,
  type WindowCloseRequestedPayload,
  type WindowTrayState,
} from '@closure/shared-contracts';
import type { CloseGuardWindowLike } from '../lifecycle/mainShutdownCoordinator';
import { formatTrayActivityLabel, getTrayMenuLabels } from './trayMenuI18n';

export const WINDOW_CLOSE_REQUESTED_CHANNEL = 'window:close-requested';
export const WINDOW_TRAY_OPEN_SETTINGS_CHANNEL = 'window:tray-open-settings';
export const DEFAULT_CLOSE_PROMPT_ACK_TIMEOUT_MS = 1_500;

export type WindowCloseDecision = 'allow-close' | 'hide-to-tray' | 'prompt-renderer';

export interface TrayWebContentsLike {
  readonly mainFrame?: unknown;
  isDestroyed(): boolean;
  isCrashed?: () => boolean;
  isLoading?: () => boolean;
  send(channel: string, ...args: unknown[]): void;
  once?: (event: 'did-finish-load', listener: () => void) => void;
  on(event: 'render-process-gone', listener: (...args: unknown[]) => void): void;
}

export interface TrayWindowLike extends CloseGuardWindowLike {
  readonly webContents: TrayWebContentsLike;
  isVisible?: () => boolean;
  isMinimized?: () => boolean;
  restore?: () => void;
  show?: () => void;
  hide?: () => void;
  focus?: () => void;
  setSkipTaskbar?: (skip: boolean) => void;
  on(event: 'close', listener: (e: { preventDefault(): void }) => void): void;
  on(event: 'closed', listener: () => void): void;
  on(event: 'show', listener: () => void): void;
  on(event: 'hide', listener: () => void): void;
  removeListener?: {
    (event: 'show', listener: () => void): void;
    (event: 'hide', listener: () => void): void;
  };
}

export interface NativeImageLike {
  isEmpty(): boolean;
  resize(options: {
    width?: number;
    height?: number;
    quality?: 'good' | 'better' | 'best';
  }): NativeImageLike;
}

export interface NativeImageApiLike {
  createFromPath(filePath: string): NativeImageLike;
}

export interface TrayInstanceLike {
  setToolTip(tip: string): void;
  setContextMenu(menu: unknown): void;
  on(event: 'click' | 'double-click', listener: () => void): void;
  destroy(): void;
  isDestroyed?: () => boolean;
}

export interface TrayMenuApiLike {
  buildFromTemplate(template: MenuItemConstructorOptions[]): unknown;
}

export interface TrayLoggerLike {
  info?(objOrMsg: unknown, msg?: string): void;
  warn(objOrMsg: unknown, msg?: string): void;
}

export interface TrayPreferencesSlice {
  readonly locale?: string | null;
  readonly closeBehavior?: CloseBehavior;
  readonly showTrayIcon?: boolean;
}

export interface TrayManagerDeps {
  readonly platform?: NodeJS.Platform;
  readonly smokeMode?: boolean;
  readonly backgroundWindow?: boolean;
  readonly appRootDir?: string;
  readonly systemLocale?: string | null;
  readonly getMainWindow: () => TrayWindowLike | null;
  readonly createWindow?: () => void;
  readonly focusApp?: () => void;
  readonly isShutdownStarted: () => boolean;
  readonly isMacosQuitting: () => boolean;
  readonly onExplicitQuitRequested?: () => void;
  readonly onCloseCancelled?: () => void;
  readonly requestAppQuit: () => void;
  readonly readPreferences: () => TrayPreferencesSlice;
  readonly persistCloseBehavior?: (behavior: CloseBehavior) => void;
  readonly hasMainProcessActiveWork?: () => boolean;
  readonly logger?: TrayLoggerLike;
  readonly fileExists?: (filePath: string) => boolean;
  readonly nativeImageApi?: NativeImageApiLike;
  readonly createTray?: (icon: NativeImageLike | string) => TrayInstanceLike;
  readonly menuApi?: TrayMenuApiLike;
  readonly closePromptAckTimeoutMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface TrayManagerController {
  initialize(): boolean;
  isTraySupported(): boolean;
  isTrayActive(): boolean;
  isExplicitQuitRequested(): boolean;
  isActiveWorkQuitConfirmed(): boolean;
  cancelExplicitQuit(): void;
  syncPreferences(prefs?: TrayPreferencesSlice): void;
  setRendererActivity(activity: TrayActivityPayload): void;
  setMainActivity(activity: TrayActivityPayload): void;
  hasActiveBackgroundWork(): boolean;
  getState(): WindowTrayState;
  showMainWindow(): boolean;
  hideToTray(targetWin?: TrayWindowLike | null): boolean;
  openSettingsFromTray(): void;
  requestExplicitQuit(): void;
  handleWindowClose(win: TrayWindowLike, event: { preventDefault(): void }): WindowCloseDecision;
  resolveCloseRequest(input: ResolveCloseRequestInput): ResolveCloseRequestResult;
  wrapWindowForCloseGuard<T extends TrayWindowLike>(win: T): CloseGuardWindowLike;
  buildMenuTemplate(): MenuItemConstructorOptions[];
  refreshMenu(): void;
  destroy(): void;
}

function isWindowAlive(win: TrayWindowLike | null | undefined): win is TrayWindowLike {
  if (!win) return false;
  return typeof win.isDestroyed === 'function' ? !win.isDestroyed() : true;
}

function isWebContentsResponsive(wc: TrayWebContentsLike | undefined): wc is TrayWebContentsLike {
  if (!wc || wc.isDestroyed()) return false;
  if (typeof wc.isCrashed === 'function' && wc.isCrashed()) return false;
  if (typeof wc.isLoading === 'function' && wc.isLoading()) return false;
  return true;
}

/**
 * Resolve the tray icon asset per platform and scale cleanly without calling
 * `setTemplateImage(true)` on macOS (Closure's icon is full-color RGBA).
 */
export function resolveTrayIcon(options: {
  readonly platform?: NodeJS.Platform;
  readonly appRootDir?: string;
  readonly fileExists?: (filePath: string) => boolean;
  readonly nativeImageApi?: NativeImageApiLike;
}): NativeImageLike | string {
  const platform = options.platform ?? process.platform;
  const rootDir = options.appRootDir ?? path.join(__dirname, '../..');
  const checkExists = options.fileExists ?? existsSync;
  const imageApi = options.nativeImageApi ?? nativeImage;

  const candidates =
    platform === 'win32'
      ? [path.join(rootDir, 'resources', 'icon.ico'), path.join(rootDir, 'resources', 'icon.png')]
      : [
          path.join(rootDir, 'build', 'icons', '32x32.png'),
          path.join(rootDir, 'resources', 'icon.png'),
          path.join(rootDir, 'build', 'icons', '256x256.png'),
        ];

  let iconPath = candidates[candidates.length - 1]!;
  for (const candidate of candidates) {
    try {
      if (checkExists(candidate)) {
        iconPath = candidate;
        break;
      }
    } catch {
      // Ignore stat errors and continue fallback chain.
    }
  }

  if (platform === 'darwin' || platform === 'linux') {
    const targetSize = platform === 'darwin' ? 18 : 32;
    try {
      if (typeof imageApi?.createFromPath === 'function') {
        const img = imageApi.createFromPath(iconPath);
        if (img && !img.isEmpty()) {
          // Never call setTemplateImage(true) on Closure's full-color icon (turns black on macOS).
          return img.resize({ width: targetSize, height: targetSize, quality: 'best' });
        }
      }
    } catch {
      // Fall back to raw icon path string if nativeImage fails.
    }
  }

  return iconPath;
}

export function createTrayManager(deps: TrayManagerDeps): TrayManagerController {
  const platform = deps.platform ?? process.platform;
  const isDisabledByMode = Boolean(deps.smokeMode || deps.backgroundWindow);
  const createTrayImpl =
    deps.createTray ??
    ((icon: NativeImageLike | string) =>
      new Tray(icon as NativeImage | string) as unknown as TrayInstanceLike);
  const menuApiImpl: TrayMenuApiLike = deps.menuApi ?? Menu;
  const closePromptAckTimeoutMs =
    deps.closePromptAckTimeoutMs ?? DEFAULT_CLOSE_PROMPT_ACK_TIMEOUT_MS;
  const setTimerImpl = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimerImpl =
    deps.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));

  let destroyed = false;
  let tray: TrayInstanceLike | null = null;
  let trayAvailable = !isDisabledByMode;
  let explicitQuitRequested = false;
  let pendingClosePrompt = false;
  let closePromptAcked = false;
  let closePromptShowedActiveWork = false;
  let activeWorkQuitConfirmed = false;
  let bypassCloseInterceptionOnce = false;
  let closePromptAckTimer: ReturnType<typeof setTimeout> | null = null;

  const clearClosePromptAckTimer = (): void => {
    if (closePromptAckTimer !== null) {
      clearTimerImpl(closePromptAckTimer);
      closePromptAckTimer = null;
    }
  };
  const resetClosePrompt = (clearBypass = false): void => {
    clearClosePromptAckTimer();
    pendingClosePrompt = false;
    closePromptAcked = false;
    closePromptShowedActiveWork = false;
    activeWorkQuitConfirmed = false;
    if (clearBypass) bypassCloseInterceptionOnce = false;
  };

  const initialPrefs = deps.readPreferences();
  let currentLocale: string | null | undefined = initialPrefs.locale;
  let showTrayIcon: boolean =
    typeof initialPrefs.showTrayIcon === 'boolean'
      ? initialPrefs.showTrayIcon
      : SHOW_TRAY_ICON_DEFAULT;
  let closeBehavior: CloseBehavior = normalizeCloseBehavior(initialPrefs.closeBehavior);

  let rendererActivity: TrayActivityPayload = { running: false };
  let mainActivity: TrayActivityPayload = { running: false };

  const isTrayAlive = (): boolean =>
    Boolean(tray && (typeof tray.isDestroyed === 'function' ? !tray.isDestroyed() : true));

  const hasActiveBackgroundWork = (): boolean =>
    Boolean(rendererActivity.running || mainActivity.running || deps.hasMainProcessActiveWork?.());

  const getEffectiveActivity = (): TrayActivityPayload => {
    if (rendererActivity.running) return rendererActivity;
    if (mainActivity.running) return mainActivity;
    if (deps.hasMainProcessActiveWork?.()) return { running: true };
    return { running: false };
  };

  const isMainWindowVisible = (): boolean => {
    const win = deps.getMainWindow();
    if (!isWindowAlive(win)) return false;
    if (typeof win.isVisible === 'function') return win.isVisible();
    return true;
  };

  const destroyNativeTrayOnly = (): void => {
    const active = tray;
    tray = null;
    if (!active) return;
    try {
      if (typeof active.isDestroyed !== 'function' || !active.isDestroyed()) {
        active.destroy();
      }
    } catch (err) {
      deps.logger?.warn(
        { err: err instanceof Error ? err.message : String(err), platform },
        'trayManager: failed to destroy native tray (non-fatal)',
      );
    }
  };

  const showMainWindow = (): boolean => {
    if (destroyed || isDisabledByMode || deps.isShutdownStarted()) return false;
    const win = deps.getMainWindow();
    if (isWindowAlive(win)) {
      if (platform !== 'darwin') {
        try {
          win.setSkipTaskbar?.(false);
        } catch {
          /* ignore */
        }
      }
      if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore?.();
      win.show?.();
      win.focus?.();
      deps.focusApp?.();
      refreshMenu();
      return true;
    }
    if (
      !explicitQuitRequested &&
      !deps.isMacosQuitting() &&
      typeof deps.createWindow === 'function'
    ) {
      deps.createWindow();
      deps.focusApp?.();
      refreshMenu();
      return true;
    }
    return false;
  };

  const hideToTray = (targetWin?: TrayWindowLike | null): boolean => {
    if (destroyed || isDisabledByMode || !showTrayIcon || !trayAvailable || !isTrayAlive()) {
      return false;
    }
    const win = targetWin ?? deps.getMainWindow();
    if (!isWindowAlive(win)) return false;
    resetClosePrompt(true);
    win.hide?.();
    if (platform !== 'darwin') {
      try {
        win.setSkipTaskbar?.(true);
      } catch {
        /* ignore */
      }
    }
    refreshMenu();
    return true;
  };

  const sendOpenSettingsToWindow = (win: TrayWindowLike): void => {
    if (!isWindowAlive(win)) return;
    const wc = win.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (typeof wc.isLoading === 'function' && wc.isLoading() && typeof wc.once === 'function') {
      wc.once('did-finish-load', () => {
        if (isWindowAlive(win) && !win.webContents.isDestroyed()) {
          try {
            win.webContents.send(WINDOW_TRAY_OPEN_SETTINGS_CHANNEL);
          } catch {
            /* ignore */
          }
        }
      });
      return;
    }
    try {
      wc.send(WINDOW_TRAY_OPEN_SETTINGS_CHANNEL);
    } catch {
      /* ignore */
    }
  };

  const openSettingsFromTray = (): void => {
    if (destroyed || isDisabledByMode || deps.isShutdownStarted()) return;
    showMainWindow();
    const win = deps.getMainWindow();
    if (win) sendOpenSettingsToWindow(win);
  };

  const requestExplicitQuit = (): void => {
    clearClosePromptAckTimer();
    pendingClosePrompt = false;
    closePromptAcked = false;
    closePromptShowedActiveWork = false;
    bypassCloseInterceptionOnce = false;
    explicitQuitRequested = true;
    deps.onExplicitQuitRequested?.();
    deps.requestAppQuit();
  };

  const buildMenuTemplate = (): MenuItemConstructorOptions[] => {
    const { labels } = getTrayMenuLabels(currentLocale, deps.systemLocale);
    const visible = isMainWindowVisible();
    const statusLabel = formatTrayActivityLabel(labels, getEffectiveActivity());
    return [
      {
        label: visible ? labels.hideToTray : labels.showWindow,
        click: () => {
          if (isMainWindowVisible()) {
            hideToTray();
          } else {
            showMainWindow();
          }
        },
      },
      {
        label: labels.openSettings,
        click: () => openSettingsFromTray(),
      },
      { type: 'separator' },
      {
        label: statusLabel,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: labels.quitApp,
        click: () => requestExplicitQuit(),
      },
    ];
  };

  const refreshMenu = (): void => {
    if (!isTrayAlive() || !tray) return;
    const { labels } = getTrayMenuLabels(currentLocale, deps.systemLocale);
    try {
      tray.setToolTip(labels.tooltip);
      const menu = menuApiImpl.buildFromTemplate(buildMenuTemplate());
      tray.setContextMenu(menu);
    } catch (err) {
      deps.logger?.warn(
        { err: err instanceof Error ? err.message : String(err), platform },
        'trayManager: failed to refresh tray context menu (non-fatal)',
      );
    }
  };

  const ensureTray = (): boolean => {
    if (destroyed || isDisabledByMode || !showTrayIcon) return false;
    if (isTrayAlive()) {
      trayAvailable = true;
      refreshMenu();
      return true;
    }
    try {
      const icon = resolveTrayIcon({
        platform,
        appRootDir: deps.appRootDir,
        fileExists: deps.fileExists,
        nativeImageApi: deps.nativeImageApi,
      });
      const instance = createTrayImpl(icon);
      if (!instance) {
        trayAvailable = false;
        return false;
      }
      tray = instance;
      trayAvailable = true;
      if (platform === 'win32') {
        instance.on('click', () => showMainWindow());
        instance.on('double-click', () => showMainWindow());
      }
      refreshMenu();
      return true;
    } catch (err) {
      tray = null;
      trayAvailable = false;
      deps.logger?.warn(
        { err: err instanceof Error ? err.message : String(err), platform },
        'trayManager: native OS tray unavailable — disabling tray interception so window close quits cleanly',
      );
      return false;
    }
  };

  const syncPreferences = (nextPrefs?: TrayPreferencesSlice): void => {
    const prefs = nextPrefs ?? deps.readPreferences();
    currentLocale = prefs.locale;
    closeBehavior = normalizeCloseBehavior(prefs.closeBehavior);
    const nextShowTray =
      typeof prefs.showTrayIcon === 'boolean' ? prefs.showTrayIcon : SHOW_TRAY_ICON_DEFAULT;
    showTrayIcon = nextShowTray;

    if (destroyed || isDisabledByMode) return;

    if (!showTrayIcon) {
      destroyNativeTrayOnly();
      // Never strand a hidden window when the user disables the tray icon.
      const win = deps.getMainWindow();
      if (isWindowAlive(win) && typeof win.isVisible === 'function' && !win.isVisible()) {
        showMainWindow();
      }
      return;
    }

    if (showTrayIcon && !isTrayAlive()) ensureTray();
    else if (showTrayIcon) refreshMenu();
  };

  const handleWindowClose = (
    win: TrayWindowLike,
    event: { preventDefault(): void },
  ): WindowCloseDecision => {
    if (bypassCloseInterceptionOnce) {
      clearClosePromptAckTimer();
      pendingClosePrompt = false;
      closePromptAcked = false;
      return 'allow-close';
    }

    if (
      destroyed ||
      explicitQuitRequested ||
      deps.isShutdownStarted() ||
      deps.isMacosQuitting() ||
      isDisabledByMode
    ) {
      return 'allow-close';
    }

    // Even when tray is disabled or unavailable, explicit closeBehavior === 'quit' on macOS
    // must trigger a real quit rather than leaving the app resident in Dock.
    if (closeBehavior === 'quit') {
      if (platform === 'darwin') {
        explicitQuitRequested = true;
        deps.onExplicitQuitRequested?.();
      }
      return 'allow-close';
    }

    if (!showTrayIcon || !trayAvailable || !isTrayAlive()) {
      return 'allow-close';
    }

    if (closeBehavior === 'minimize-to-tray') {
      event.preventDefault();
      hideToTray(win);
      return 'hide-to-tray';
    }

    // closeBehavior === 'ask'
    const wc = win.webContents;
    if (!isWebContentsResponsive(wc)) {
      clearClosePromptAckTimer();
      pendingClosePrompt = false;
      closePromptAcked = false;
      return 'allow-close';
    }

    if (pendingClosePrompt) {
      event.preventDefault();
      return 'prompt-renderer';
    }

    const payload: WindowCloseRequestedPayload = {
      hasActiveBackgroundWork: hasActiveBackgroundWork(),
      trayAvailable: true,
    };
    try {
      wc.send(WINDOW_CLOSE_REQUESTED_CHANNEL, payload);
      pendingClosePrompt = true;
      closePromptAcked = false;
      closePromptShowedActiveWork = payload.hasActiveBackgroundWork;
      activeWorkQuitConfirmed = false;
      event.preventDefault();
      clearClosePromptAckTimer();
      if (closePromptAckTimeoutMs > 0) {
        const timer = setTimerImpl(() => {
          closePromptAckTimer = null;
          if (!pendingClosePrompt || closePromptAcked || destroyed) return;
          pendingClosePrompt = false;
          closePromptAcked = false;
          bypassCloseInterceptionOnce = true;
          deps.logger?.warn(
            { timeoutMs: closePromptAckTimeoutMs, platform },
            'trayManager: close-requested prompt received no renderer ack before timeout; falling back to normal close',
          );
          if (isWindowAlive(win)) {
            win.close();
          } else {
            bypassCloseInterceptionOnce = false;
          }
        }, closePromptAckTimeoutMs);
        (timer as { unref?: () => void } | null)?.unref?.();
        closePromptAckTimer = timer;
      }
      return 'prompt-renderer';
    } catch {
      clearClosePromptAckTimer();
      pendingClosePrompt = false;
      closePromptAcked = false;
      return 'allow-close';
    }
  };

  const resolveCloseRequest = (input: ResolveCloseRequestInput): ResolveCloseRequestResult => {
    if (!input || typeof input !== 'object' || !isValidCloseRequestAction(input.action)) {
      throw new Error('tray: invalid-close-request-action');
    }
    const { action, remember } = input;
    clearClosePromptAckTimer();

    if (action === 'ack') {
      if (pendingClosePrompt) {
        closePromptAcked = true;
      }
      return { ok: true, action: 'ack' };
    }

    const confirmedActiveWorkQuit = action === 'quit' && closePromptShowedActiveWork;
    pendingClosePrompt = false;
    closePromptAcked = false;
    closePromptShowedActiveWork = false;
    activeWorkQuitConfirmed = confirmedActiveWorkQuit;
    bypassCloseInterceptionOnce = false;

    let persistedCloseBehavior: CloseBehavior | undefined;
    if (remember === true && (action === 'minimize-to-tray' || action === 'quit')) {
      closeBehavior = action;
      deps.persistCloseBehavior?.(action);
      persistedCloseBehavior = action;
    }

    if (action === 'cancel') {
      deps.onCloseCancelled?.();
      return { ok: true, action };
    }

    if (action === 'minimize-to-tray') {
      if (!isTrayAlive() && showTrayIcon && !isDisabledByMode && !destroyed) {
        ensureTray();
      }
      const hidden = hideToTray();
      return {
        ok: hidden,
        action,
        ...(persistedCloseBehavior ? { persistedCloseBehavior } : {}),
      };
    }

    // action === 'quit'
    requestExplicitQuit();
    return {
      ok: true,
      action,
      ...(persistedCloseBehavior ? { persistedCloseBehavior } : {}),
    };
  };

  const wrapWindowForCloseGuard = <T extends TrayWindowLike>(win: T): CloseGuardWindowLike => {
    const resetClosePromptLocal = resetClosePrompt;
    const onShowOrHide = () => {
      if (!isMainWindowVisible()) resetClosePromptLocal();
      refreshMenu();
    };
    const onClosed = () => {
      resetClosePromptLocal(true);
      win.removeListener?.('show', onShowOrHide);
      win.removeListener?.('hide', onShowOrHide);
      refreshMenu();
    };
    win.on('show', onShowOrHide);
    win.on('hide', onShowOrHide);

    return {
      get webContents() {
        return win.webContents;
      },
      isDestroyed: () => win.isDestroyed(),
      close: () => win.close(),
      on(event: 'close' | 'closed', listener: (...args: any[]) => void) {
        if (event === 'close') {
          win.on('close', (e: { preventDefault(): void }) => {
            const decision = handleWindowClose(win, e);
            if (decision === 'allow-close') {
              listener(e);
            }
          });
          return;
        }
        win.on('closed', () => {
          onClosed();
          listener();
        });
      },
    };
  };

  return {
    initialize: () => {
      if (destroyed || isDisabledByMode) {
        trayAvailable = false;
        return false;
      }
      if (!showTrayIcon) return false;
      return ensureTray();
    },
    isTraySupported: () => !isDisabledByMode && trayAvailable,
    isTrayActive: () => isTrayAlive(),
    isExplicitQuitRequested: () => explicitQuitRequested,
    isActiveWorkQuitConfirmed: () => activeWorkQuitConfirmed,
    cancelExplicitQuit: () => {
      explicitQuitRequested = false;
      resetClosePrompt(true);
    },
    syncPreferences,
    setRendererActivity: (activity: TrayActivityPayload) => {
      const nextRunning = Boolean(activity?.running);
      const nextSummary =
        typeof activity?.summary === 'string' ? activity.summary.slice(0, 120) : undefined;
      if (rendererActivity.running === nextRunning && rendererActivity.summary === nextSummary)
        return;
      rendererActivity = { running: nextRunning, ...(nextSummary ? { summary: nextSummary } : {}) };
      refreshMenu();
    },
    setMainActivity: (activity: TrayActivityPayload) => {
      const nextRunning = Boolean(activity?.running);
      const nextSummary =
        typeof activity?.summary === 'string' ? activity.summary.slice(0, 120) : undefined;
      if (mainActivity.running === nextRunning && mainActivity.summary === nextSummary) return;
      mainActivity = { running: nextRunning, ...(nextSummary ? { summary: nextSummary } : {}) };
      refreshMenu();
    },
    hasActiveBackgroundWork,
    getState: (): WindowTrayState => ({
      supported: !isDisabledByMode && trayAvailable,
      active: isTrayAlive(),
      closeBehavior,
      showTrayIcon,
      hasActiveBackgroundWork: hasActiveBackgroundWork(),
    }),
    showMainWindow,
    hideToTray,
    openSettingsFromTray,
    requestExplicitQuit,
    handleWindowClose,
    resolveCloseRequest,
    wrapWindowForCloseGuard,
    buildMenuTemplate,
    refreshMenu,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      resetClosePrompt(true);
      destroyNativeTrayOnly();
    },
  };
}
