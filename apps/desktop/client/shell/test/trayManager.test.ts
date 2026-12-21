import path from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { APP_MENU_SUPPORTED_LOCALES } from '../main/appMenu';
import {
  attachWindowCloseGuard,
  type CloseGuardIpcLike,
} from '../main/lifecycle/mainShutdownCoordinator';
import { createMacosLifecycleController } from '../main/platform/macosLifecycle';
import {
  TRAY_MENU_LABELS,
  formatTrayActivityLabel,
  getTrayMenuLabels,
} from '../main/platform/trayMenuI18n';
import {
  DEFAULT_CLOSE_PROMPT_ACK_TIMEOUT_MS,
  WINDOW_CLOSE_REQUESTED_CHANNEL,
  WINDOW_TRAY_OPEN_SETTINGS_CHANNEL,
  createTrayManager,
  resolveTrayIcon,
  type NativeImageLike,
  type TrayInstanceLike,
  type TrayManagerDeps,
  type TrayPreferencesSlice,
  type TrayWindowLike,
} from '../main/platform/trayManager';

function createFakeWindow(options?: {
  visible?: boolean;
  minimized?: boolean;
  crashed?: boolean;
  loading?: boolean;
  sendThrows?: boolean;
}) {
  let destroyed = false;
  let visible = options?.visible ?? true;
  let minimized = options?.minimized ?? false;
  let skipTaskbar = false;
  const crashed = options?.crashed ?? false;
  let loading = options?.loading ?? false;

  const winListeners: Record<string, Array<(...args: any[]) => void>> = {};
  const wcListeners: Record<string, Array<(...args: any[]) => void>> = {};
  const wcOnceListeners: Record<string, Array<(...args: any[]) => void>> = {};
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const mainFrame = { id: 'main', isDestroyed: () => false };

  const webContents = {
    mainFrame,
    isDestroyed: () => destroyed,
    isCrashed: () => crashed,
    isLoading: () => loading,
    send: vi.fn((channel: string, ...args: unknown[]) => {
      if (options?.sendThrows) throw new Error('send-failed');
      sent.push({ channel, args });
    }),
    once: (ev: 'did-finish-load', fn: () => void) => {
      (wcOnceListeners[ev] ??= []).push(fn);
    },
    on: (ev: 'render-process-gone', fn: (...args: any[]) => void) => {
      (wcListeners[ev] ??= []).push(fn);
    },
  };

  const emitWin = (ev: string, ...args: any[]) => {
    for (const fn of [...(winListeners[ev] ?? [])]) fn(...args);
  };

  const win: TrayWindowLike = {
    webContents,
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    restore: vi.fn(() => {
      minimized = false;
    }),
    show: vi.fn(() => {
      visible = true;
      emitWin('show');
    }),
    hide: vi.fn(() => {
      visible = false;
      emitWin('hide');
    }),
    focus: vi.fn(),
    setSkipTaskbar: vi.fn((skip: boolean) => {
      skipTaskbar = skip;
    }),
    close: vi.fn(() => {
      let prevented = false;
      const e = {
        preventDefault: () => {
          prevented = true;
        },
      };
      emitWin('close', e);
      if (!prevented) {
        destroyed = true;
        emitWin('closed');
      }
    }),
    on: (ev: string, fn: (...args: any[]) => void) => {
      (winListeners[ev] ??= []).push(fn);
    },
    removeListener: (ev: string, fn: (...args: any[]) => void) => {
      const list = winListeners[ev];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  return {
    win,
    sent,
    getSkipTaskbar: () => skipTaskbar,
    finishLoad: () => {
      loading = false;
      const fns = wcOnceListeners['did-finish-load']?.splice(0) ?? [];
      for (const fn of fns) fn();
    },
  };
}

function createFakeTrayHarness() {
  const instances: Array<{
    icon: unknown;
    destroyed: boolean;
    tooltip: string;
    lastMenu: MenuItemConstructorOptions[];
    listeners: Record<string, Array<() => void>>;
    tray: TrayInstanceLike;
  }> = [];

  const createTray = vi.fn((icon: unknown): TrayInstanceLike => {
    const rec = {
      icon,
      destroyed: false,
      tooltip: '',
      lastMenu: [] as MenuItemConstructorOptions[],
      listeners: {} as Record<string, Array<() => void>>,
      tray: null as unknown as TrayInstanceLike,
    };
    const tray: TrayInstanceLike = {
      setToolTip: vi.fn((tip: string) => {
        rec.tooltip = tip;
      }),
      setContextMenu: vi.fn((menu: unknown) => {
        rec.lastMenu = menu as MenuItemConstructorOptions[];
      }),
      on: vi.fn((ev: 'click' | 'double-click', fn: () => void) => {
        (rec.listeners[ev] ??= []).push(fn);
      }),
      destroy: vi.fn(() => {
        rec.destroyed = true;
      }),
      isDestroyed: () => rec.destroyed,
    };
    rec.tray = tray;
    instances.push(rec);
    return tray;
  });

  const menuApi = {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => template),
  };

  return { instances, createTray, menuApi };
}

function createCloseGuardIpc() {
  const listeners: Record<
    string,
    Array<(e: { sender: unknown; senderFrame?: unknown }) => void>
  > = {};
  const ipc: CloseGuardIpcLike = {
    on: (ch, fn) => {
      (listeners[ch] ??= []).push(fn);
    },
    removeListener: (ch, fn) => {
      const list = listeners[ch];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  return {
    ipc,
    emit: (
      ch: 'app:close-confirmed' | 'app:close-cancelled' | 'app:close-guard-ack',
      win: TrayWindowLike,
    ) => {
      for (const fn of [...(listeners[ch] ?? [])]) {
        fn({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
      }
    },
  };
}

function createBaseDeps(
  overrides: Partial<TrayManagerDeps> & {
    prefs?: TrayPreferencesSlice;
    win?: TrayWindowLike | null;
  } = {},
) {
  const trayHarness = createFakeTrayHarness();
  const prefs: TrayPreferencesSlice = {
    locale: 'zh-CN',
    closeBehavior: 'ask',
    showTrayIcon: true,
    ...overrides.prefs,
  };
  const winBox = { current: overrides.win ?? null };
  const requestAppQuit = vi.fn();
  const persistCloseBehavior = vi.fn();
  const onExplicitQuitRequested = vi.fn();
  const onCloseCancelled = vi.fn();
  const focusApp = vi.fn();
  const createWindow = vi.fn();
  const warn = vi.fn();

  const deps: TrayManagerDeps = {
    platform: overrides.platform ?? 'win32',
    smokeMode: overrides.smokeMode ?? false,
    backgroundWindow: overrides.backgroundWindow ?? false,
    appRootDir: overrides.appRootDir ?? path.resolve('/app'),
    getMainWindow: overrides.getMainWindow ?? (() => winBox.current),
    createWindow: overrides.createWindow ?? createWindow,
    focusApp: overrides.focusApp ?? focusApp,
    isShutdownStarted: overrides.isShutdownStarted ?? (() => false),
    isMacosQuitting: overrides.isMacosQuitting ?? (() => false),
    onExplicitQuitRequested: overrides.onExplicitQuitRequested ?? onExplicitQuitRequested,
    onCloseCancelled: overrides.onCloseCancelled ?? onCloseCancelled,
    requestAppQuit: overrides.requestAppQuit ?? requestAppQuit,
    readPreferences: overrides.readPreferences ?? (() => prefs),
    persistCloseBehavior: overrides.persistCloseBehavior ?? persistCloseBehavior,
    hasMainProcessActiveWork: overrides.hasMainProcessActiveWork,
    logger: overrides.logger ?? { warn },
    fileExists: overrides.fileExists ?? (() => true),
    nativeImageApi: overrides.nativeImageApi,
    createTray: overrides.createTray ?? trayHarness.createTray,
    menuApi: overrides.menuApi ?? trayHarness.menuApi,
  };

  return {
    deps,
    prefs,
    winBox,
    trayHarness,
    requestAppQuit,
    persistCloseBehavior,
    onExplicitQuitRequested,
    onCloseCancelled,
    focusApp,
    createWindow,
    warn,
  };
}

describe('trayMenuI18n (10-locale completeness)', () => {
  it('defines non-empty localized labels for all 10 official Closure locales', () => {
    expect(Object.keys(TRAY_MENU_LABELS).sort()).toEqual([...APP_MENU_SUPPORTED_LOCALES].sort());
    for (const locale of APP_MENU_SUPPORTED_LOCALES) {
      const labels = TRAY_MENU_LABELS[locale];
      expect(labels.tooltip.length).toBeGreaterThan(0);
      expect(labels.showWindow.length).toBeGreaterThan(0);
      expect(labels.hideToTray.length).toBeGreaterThan(0);
      expect(labels.openSettings.length).toBeGreaterThan(0);
      expect(labels.statusPrefix.length).toBeGreaterThan(0);
      expect(labels.statusIdle.length).toBeGreaterThan(0);
      expect(labels.statusRunning.length).toBeGreaterThan(0);
      expect(labels.quitApp.length).toBeGreaterThan(0);
    }
  });

  it('formats idle, running, and clipped summary activity labels without hardcoded strings', () => {
    const { labels } = getTrayMenuLabels('ja-JP');
    expect(formatTrayActivityLabel(labels, { running: false })).toBe(labels.statusIdle);
    expect(formatTrayActivityLabel(labels, { running: true })).toBe(labels.statusRunning);
    expect(formatTrayActivityLabel(labels, { running: true, summary: '第3章 生成中' })).toBe(
      `${labels.statusPrefix}第3章 生成中`,
    );
    const longSummary = 'a'.repeat(80);
    const clipped = formatTrayActivityLabel(labels, { running: true, summary: longSummary });
    expect(clipped.endsWith('…')).toBe(true);
    expect(clipped.length).toBeLessThan(labels.statusPrefix.length + 52);
  });
});

describe('resolveTrayIcon (cross-platform icon sizing & macOS full-color safety)', () => {
  const root = path.resolve('/fake/app');

  it('prefers resources/icon.ico on Windows and falls back to resources/icon.png', () => {
    const ico = path.join(root, 'resources', 'icon.ico');
    const png = path.join(root, 'resources', 'icon.png');
    expect(
      resolveTrayIcon({ platform: 'win32', appRootDir: root, fileExists: (p) => p === ico }),
    ).toBe(ico);
    expect(
      resolveTrayIcon({ platform: 'win32', appRootDir: root, fileExists: (p) => p === png }),
    ).toBe(png);
  });

  it('resizes macOS icon to 18x18 and NEVER calls setTemplateImage(true) on full-color icon', () => {
    const setTemplateImage = vi.fn();
    const resized: NativeImageLike = { isEmpty: () => false, resize: vi.fn() };
    const resize = vi.fn(() => resized);
    const createFromPath = vi.fn(() => ({ isEmpty: () => false, resize, setTemplateImage }));
    const icon32 = path.join(root, 'build', 'icons', '32x32.png');

    const result = resolveTrayIcon({
      platform: 'darwin',
      appRootDir: root,
      fileExists: (p) => p === icon32,
      nativeImageApi: { createFromPath },
    });

    expect(createFromPath).toHaveBeenCalledExactlyOnceWith(icon32);
    expect(resize).toHaveBeenCalledExactlyOnceWith({ width: 18, height: 18, quality: 'best' });
    expect(setTemplateImage).not.toHaveBeenCalled();
    expect(result).toBe(resized);
  });

  it('prefers build/icons/32x32.png on Linux and resizes fallback icon.png to 32x32', () => {
    const resized: NativeImageLike = { isEmpty: () => false, resize: vi.fn() };
    const resize = vi.fn(() => resized);
    const createFromPath = vi.fn(() => ({ isEmpty: () => false, resize }));
    const fallbackPng = path.join(root, 'resources', 'icon.png');

    const result = resolveTrayIcon({
      platform: 'linux',
      appRootDir: root,
      fileExists: (p) => p === fallbackPng,
      nativeImageApi: { createFromPath },
    });

    expect(createFromPath).toHaveBeenCalledExactlyOnceWith(fallbackPng);
    expect(resize).toHaveBeenCalledExactlyOnceWith({ width: 32, height: 32, quality: 'best' });
    expect(result).toBe(resized);
  });
});

describe('createTrayManager (Windows / macOS / Linux & close guard coordination)', () => {
  it('never creates a native Tray or intercepts close in smokeMode or backgroundWindow mode', () => {
    for (const mode of [{ smokeMode: true }, { backgroundWindow: true }]) {
      const fakeWin = createFakeWindow();
      const { deps, trayHarness } = createBaseDeps({
        ...mode,
        win: fakeWin.win,
        prefs: { closeBehavior: 'minimize-to-tray', showTrayIcon: true },
      });
      const manager = createTrayManager(deps);
      expect(manager.initialize()).toBe(false);
      expect(manager.isTrayActive()).toBe(false);
      expect(manager.isTraySupported()).toBe(false);
      expect(trayHarness.createTray).not.toHaveBeenCalled();

      const preventDefault = vi.fn();
      expect(manager.handleWindowClose(fakeWin.win, { preventDefault })).toBe('allow-close');
      expect(preventDefault).not.toHaveBeenCalled();
    }
  });

  it('Windows: click & double-click restore minimized/hidden window, hide sets skipTaskbar, menu label toggles', () => {
    const fakeWin = createFakeWindow({ visible: true, minimized: false });
    const { deps, trayHarness, focusApp } = createBaseDeps({
      platform: 'win32',
      win: fakeWin.win,
      prefs: { locale: 'zh-CN', closeBehavior: 'minimize-to-tray', showTrayIcon: true },
    });
    const manager = createTrayManager(deps);
    expect(manager.initialize()).toBe(true);
    expect(trayHarness.instances).toHaveLength(1);
    const inst = trayHarness.instances[0]!;
    expect(inst.lastMenu[0]?.label).toBe('隐藏到托盘');

    // Minimize to tray on close
    const preventDefault = vi.fn();
    expect(manager.handleWindowClose(fakeWin.win, { preventDefault })).toBe('hide-to-tray');
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(fakeWin.win.hide).toHaveBeenCalledOnce();
    expect(fakeWin.getSkipTaskbar()).toBe(true);
    expect(inst.lastMenu[0]?.label).toBe('显示主窗口');

    // Left-click restores & resets taskbar
    inst.listeners['click']![0]!();
    expect(fakeWin.getSkipTaskbar()).toBe(false);
    expect(fakeWin.win.show).toHaveBeenCalledOnce();
    expect(fakeWin.win.focus).toHaveBeenCalledOnce();
    expect(focusApp).toHaveBeenCalledOnce();
    expect(inst.lastMenu[0]?.label).toBe('隐藏到托盘');

    // Double-click restores minimized window
    const minWin = createFakeWindow({ visible: true, minimized: true });
    const ctx2 = createBaseDeps({ platform: 'win32', win: minWin.win });
    const m2 = createTrayManager(ctx2.deps);
    m2.initialize();
    ctx2.trayHarness.instances[0]!.listeners['double-click']![0]!();
    expect(minWin.win.restore).toHaveBeenCalledOnce();
    expect(minWin.win.show).toHaveBeenCalledOnce();
    expect(minWin.win.focus).toHaveBeenCalledOnce();
  });

  it('macOS: hides without setSkipTaskbar, Cmd+Q & quit behavior bypass prompt and trigger real quit, Dock activate wakes hidden window', () => {
    const lifecycle = createMacosLifecycleController();
    const fakeWin = createFakeWindow({ visible: true });
    const ipcHarness = createCloseGuardIpc();
    const { deps, trayHarness, requestAppQuit } = createBaseDeps({
      platform: 'darwin',
      win: fakeWin.win,
      prefs: { locale: 'en-US', closeBehavior: 'minimize-to-tray', showTrayIcon: true },
      isMacosQuitting: () => lifecycle.isQuitting(),
      onExplicitQuitRequested: () => lifecycle.markBeforeQuit(),
      onCloseCancelled: () => lifecycle.cancelQuitIntent(),
    });
    const manager = createTrayManager(deps);
    manager.initialize();

    // macOS does not attach click handler overriding native menu bar click
    expect(trayHarness.instances[0]!.listeners['click']).toBeUndefined();

    // Wire real attachWindowCloseGuard via wrapWindowForCloseGuard
    attachWindowCloseGuard(manager.wrapWindowForCloseGuard(fakeWin.win), ipcHarness.ipc, {
      onCloseCancelled: () => {
        lifecycle.cancelQuitIntent();
        manager.cancelExplicitQuit();
      },
      onClosed: () => {
        lifecycle.handleWindowClosed({
          platform: 'darwin',
          isShutdownStarted: () => false,
          requestQuit: requestAppQuit,
        });
      },
    });

    // Red close button with minimize-to-tray hides WITHOUT sending app:before-close
    fakeWin.win.close();
    expect(fakeWin.win.hide).toHaveBeenCalledOnce();
    expect(fakeWin.win.setSkipTaskbar).not.toHaveBeenCalled();
    expect(fakeWin.sent).toEqual([]);
    expect(fakeWin.win.isDestroyed()).toBe(false);

    // Dock activate wakes hidden window
    expect(
      lifecycle.handleActivate({
        platform: 'darwin',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: false,
        getMainWindow: () => fakeWin.win,
        getAllWindowCount: () => 1,
        createWindow: vi.fn(),
      }),
    ).toBe('focused');
    expect(fakeWin.win.show).toHaveBeenCalledOnce();

    // Switching to closeBehavior === 'quit' on macOS marks explicit quit & quits consistently
    manager.syncPreferences({ locale: 'en-US', closeBehavior: 'quit', showTrayIcon: true });
    fakeWin.win.close();
    expect(lifecycle.isQuitting()).toBe(true);
    expect(fakeWin.sent.map((s) => s.channel)).toEqual(['app:before-close']);
    ipcHarness.emit('app:close-confirmed', fakeWin.win);
    expect(fakeWin.win.isDestroyed()).toBe(true);
    expect(requestAppQuit).toHaveBeenCalledOnce();
  });

  it('Linux: catches Tray constructor failure, logs warn, and allows close without black-hole hiding', () => {
    const fakeWin = createFakeWindow({ visible: true });
    const { deps, warn } = createBaseDeps({
      platform: 'linux',
      win: fakeWin.win,
      prefs: { locale: 'en-US', closeBehavior: 'minimize-to-tray', showTrayIcon: true },
      createTray: () => {
        throw new Error('StatusNotifierWatcher unavailable');
      },
    });
    const manager = createTrayManager(deps);
    expect(manager.initialize()).toBe(false);
    expect(manager.isTraySupported()).toBe(false);
    expect(manager.isTrayActive()).toBe(false);
    expect(warn).toHaveBeenCalledOnce();

    const preventDefault = vi.fn();
    expect(manager.handleWindowClose(fakeWin.win, { preventDefault })).toBe('allow-close');
    expect(preventDefault).not.toHaveBeenCalled();
    expect(fakeWin.win.hide).not.toHaveBeenCalled();
  });

  it('ask mode: prompts renderer once (re-entrancy locked), handles cancel / remember+minimize / remember+quit, and falls back when renderer is crashed/loading', () => {
    const fakeWin = createFakeWindow({ visible: true });
    const ipcHarness = createCloseGuardIpc();
    const { deps, persistCloseBehavior, requestAppQuit, onExplicitQuitRequested } = createBaseDeps({
      platform: 'win32',
      win: fakeWin.win,
      prefs: { locale: 'zh-CN', closeBehavior: 'ask', showTrayIcon: true },
    });
    const manager = createTrayManager(deps);
    manager.initialize();
    manager.setRendererActivity({ running: true, summary: '章节链推演中' });

    attachWindowCloseGuard(manager.wrapWindowForCloseGuard(fakeWin.win), ipcHarness.ipc, {});

    // Rapid double click on X sends window:close-requested only ONCE and never sends app:before-close
    fakeWin.win.close();
    fakeWin.win.close();
    expect(fakeWin.sent).toEqual([
      {
        channel: WINDOW_CLOSE_REQUESTED_CHANNEL,
        args: [{ hasActiveBackgroundWork: true, trayAvailable: true }],
      },
    ]);

    // Cancel keeps window open and releases re-entrancy lock
    expect(manager.resolveCloseRequest({ action: 'cancel' })).toEqual({
      ok: true,
      action: 'cancel',
    });
    expect(fakeWin.win.hide).not.toHaveBeenCalled();

    // Next X click sends again
    fakeWin.win.close();
    expect(fakeWin.sent).toHaveLength(2);

    // Resolve minimize-to-tray + remember: true persists preference and hides
    expect(manager.resolveCloseRequest({ action: 'minimize-to-tray', remember: true })).toEqual({
      ok: true,
      action: 'minimize-to-tray',
      persistedCloseBehavior: 'minimize-to-tray',
    });
    expect(persistCloseBehavior).toHaveBeenCalledExactlyOnceWith('minimize-to-tray');
    expect(fakeWin.win.hide).toHaveBeenCalledOnce();

    // Resolve quit + remember: true persists preference and triggers explicit quit
    expect(manager.resolveCloseRequest({ action: 'quit', remember: true })).toEqual({
      ok: true,
      action: 'quit',
      persistedCloseBehavior: 'quit',
    });
    expect(persistCloseBehavior).toHaveBeenLastCalledWith('quit');
    expect(onExplicitQuitRequested).toHaveBeenCalledOnce();
    expect(requestAppQuit).toHaveBeenCalledOnce();

    // Crashed / loading / throwing renderer falls back to allow-close (never traps user)
    for (const opts of [{ crashed: true }, { loading: true }, { sendThrows: true }]) {
      const badWin = createFakeWindow(opts);
      const badCtx = createBaseDeps({
        win: badWin.win,
        prefs: { closeBehavior: 'ask', showTrayIcon: true },
      });
      const badManager = createTrayManager(badCtx.deps);
      badManager.initialize();
      const preventDefault = vi.fn();
      expect(badManager.handleWindowClose(badWin.win, { preventDefault })).toBe('allow-close');
      expect(preventDefault).not.toHaveBeenCalled();
    }
  });

  it('live-updates 10-locale menu, activity status, tray visibility toggle, open-settings push, and shutdown destroy()', () => {
    const fakeWin = createFakeWindow({ visible: false, loading: true });
    const { deps, trayHarness, requestAppQuit } = createBaseDeps({
      platform: 'win32',
      win: fakeWin.win,
      prefs: { locale: 'zh-CN', closeBehavior: 'ask', showTrayIcon: true },
    });
    const manager = createTrayManager(deps);
    manager.initialize();
    const inst = trayHarness.instances[0]!;
    expect(inst.lastMenu[3]).toMatchObject({ label: '状态：空闲', enabled: false });

    // Activity update refreshes menu
    manager.setRendererActivity({ running: true });
    expect(inst.lastMenu[3]).toMatchObject({ label: '状态：AI 创作运行中', enabled: false });

    // Locale switch refreshes all menu items to Japanese
    manager.syncPreferences({ locale: 'ja-JP', closeBehavior: 'ask', showTrayIcon: true });
    expect(inst.lastMenu[0]?.label).toBe(TRAY_MENU_LABELS['ja-JP'].showWindow);
    expect(inst.lastMenu[1]?.label).toBe(TRAY_MENU_LABELS['ja-JP'].openSettings);
    expect(inst.lastMenu[3]?.label).toBe(TRAY_MENU_LABELS['ja-JP'].statusRunning);
    expect(inst.lastMenu[5]?.label).toBe(TRAY_MENU_LABELS['ja-JP'].quitApp);

    // Open Settings restores window & defers push until did-finish-load
    inst.lastMenu[1]?.click?.({} as never, undefined, {} as never);
    expect(fakeWin.win.show).toHaveBeenCalledOnce();
    expect(fakeWin.sent).toEqual([]);
    fakeWin.finishLoad();
    expect(fakeWin.sent).toEqual([{ channel: WINDOW_TRAY_OPEN_SETTINGS_CHANNEL, args: [] }]);

    // Disabling showTrayIcon destroys tray & restores hidden window so it cannot be stranded
    fakeWin.win.hide!();
    manager.syncPreferences({ locale: 'ja-JP', closeBehavior: 'ask', showTrayIcon: false });
    expect(inst.destroyed).toBe(true);
    expect(manager.isTrayActive()).toBe(false);
    expect(fakeWin.win.show).toHaveBeenCalledTimes(2);

    // Re-enabling showTrayIcon creates a fresh tray
    manager.syncPreferences({ locale: 'en-US', closeBehavior: 'ask', showTrayIcon: true });
    expect(trayHarness.instances).toHaveLength(2);
    expect(manager.isTrayActive()).toBe(true);

    // Quit menu item triggers explicit quit
    trayHarness.instances[1]!.lastMenu[5]?.click?.({} as never, undefined, {} as never);
    expect(manager.isExplicitQuitRequested()).toBe(true);
    expect(requestAppQuit).toHaveBeenCalledOnce();

    // Shutdown destroy() is idempotent and clears native tray icon
    manager.destroy();
    manager.destroy();
    expect(trayHarness.instances[1]!.destroyed).toBe(true);
    expect(manager.isTrayActive()).toBe(false);
  });

  it('Windows second-instance via macosLifecycle resets skipTaskbar for a tray-hidden window', () => {
    const lifecycle = createMacosLifecycleController();
    const fakeWin = createFakeWindow({ visible: false });
    fakeWin.win.setSkipTaskbar!(true);

    expect(
      lifecycle.handleSecondInstance({
        platform: 'win32',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: false,
        getMainWindow: () => fakeWin.win,
      }),
    ).toBe('focused');
    expect(fakeWin.getSkipTaskbar()).toBe(false);
    expect(fakeWin.win.show).toHaveBeenCalledOnce();
    expect(fakeWin.win.focus).toHaveBeenCalledOnce();
  });

  it('ask mode fallback: without renderer ack within 1500ms, bypasses interception once and falls through to normal close without deadlock', () => {
    vi.useFakeTimers();
    try {
      const fakeWin = createFakeWindow({ visible: true });
      const ipcHarness = createCloseGuardIpc();
      const onClosed = vi.fn();
      const { deps, warn } = createBaseDeps({
        platform: 'win32',
        win: fakeWin.win,
        prefs: { locale: 'zh-CN', closeBehavior: 'ask', showTrayIcon: true },
      });
      const manager = createTrayManager(deps);
      manager.initialize();

      attachWindowCloseGuard(manager.wrapWindowForCloseGuard(fakeWin.win), ipcHarness.ipc, {
        onClosed,
      });

      // Click X: sends window:close-requested, does NOT send app:before-close yet
      fakeWin.win.close();
      expect(fakeWin.sent.map((s) => s.channel)).toEqual([WINDOW_CLOSE_REQUESTED_CHANNEL]);
      expect(fakeWin.win.isDestroyed()).toBe(false);

      // Advance 1500ms without renderer ack -> logs warning, bypasses tray once, enters attachWindowCloseGuard
      vi.advanceTimersByTime(DEFAULT_CLOSE_PROMPT_ACK_TIMEOUT_MS);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: DEFAULT_CLOSE_PROMPT_ACK_TIMEOUT_MS }),
        expect.stringContaining('no renderer ack'),
      );
      expect(fakeWin.sent.map((s) => s.channel)).toEqual([
        WINDOW_CLOSE_REQUESTED_CHANNEL,
        'app:before-close',
      ]);

      // Confirm close -> window closes cleanly (zero deadlock)
      ipcHarness.emit('app:close-confirmed', fakeWin.win);
      expect(fakeWin.win.isDestroyed()).toBe(true);
      expect(onClosed).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ask mode handshake: renderer ack cancels 1500ms fallback timer, keeps re-entrancy lock, and honors subsequent minimize/quit/cancel decisions', () => {
    vi.useFakeTimers();
    try {
      const fakeWin = createFakeWindow({ visible: true });
      const ipcHarness = createCloseGuardIpc();
      const { deps, requestAppQuit, onExplicitQuitRequested, onCloseCancelled } = createBaseDeps({
        platform: 'win32',
        win: fakeWin.win,
        prefs: { locale: 'zh-CN', closeBehavior: 'ask', showTrayIcon: true },
      });
      const manager = createTrayManager(deps);
      manager.initialize();

      attachWindowCloseGuard(manager.wrapWindowForCloseGuard(fakeWin.win), ipcHarness.ipc, {});

      // Click X -> renderer sends ack within 200ms
      fakeWin.win.close();
      vi.advanceTimersByTime(200);
      expect(manager.resolveCloseRequest({ action: 'ack' })).toEqual({ ok: true, action: 'ack' });

      // Advancing far past 1500ms must NOT trigger fallback close or app:before-close
      vi.advanceTimersByTime(10_000);
      expect(fakeWin.sent.map((s) => s.channel)).toEqual([WINDOW_CLOSE_REQUESTED_CHANNEL]);
      expect(fakeWin.win.isDestroyed()).toBe(false);

      // Duplicate X click while dialog is acked still does NOT spam window:close-requested
      fakeWin.win.close();
      expect(fakeWin.sent).toHaveLength(1);

      // User chooses cancel -> unlocks next prompt
      expect(manager.resolveCloseRequest({ action: 'cancel' })).toEqual({
        ok: true,
        action: 'cancel',
      });
      expect(onCloseCancelled).toHaveBeenCalledOnce();

      // Next X -> ack -> minimize-to-tray
      fakeWin.win.close();
      expect(fakeWin.sent).toHaveLength(2);
      expect(manager.resolveCloseRequest({ action: 'ack' })).toEqual({ ok: true, action: 'ack' });
      vi.advanceTimersByTime(5_000);
      expect(manager.resolveCloseRequest({ action: 'minimize-to-tray' })).toEqual({
        ok: true,
        action: 'minimize-to-tray',
      });
      expect(fakeWin.win.hide).toHaveBeenCalledOnce();

      // Show again -> X -> ack -> quit
      fakeWin.win.show!();
      fakeWin.win.close();
      expect(manager.resolveCloseRequest({ action: 'ack' })).toEqual({ ok: true, action: 'ack' });
      expect(manager.resolveCloseRequest({ action: 'quit' })).toEqual({ ok: true, action: 'quit' });
      expect(onExplicitQuitRequested).toHaveBeenCalledOnce();
      expect(requestAppQuit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks activeWorkQuitConfirmed only when close-dialog prompted with active work and user chose quit', () => {
    const fakeWin = createFakeWindow();
    const { deps } = createBaseDeps({
      win: fakeWin.win,
      prefs: { locale: 'zh-CN', closeBehavior: 'ask', showTrayIcon: true },
      hasMainProcessActiveWork: () => true,
    });
    const manager = createTrayManager(deps);
    manager.initialize();

    const preventDefault = vi.fn();
    expect(manager.handleWindowClose(fakeWin.win, { preventDefault })).toBe('prompt-renderer');
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(manager.isActiveWorkQuitConfirmed()).toBe(false);
    expect(manager.resolveCloseRequest({ action: 'quit' })).toEqual({ ok: true, action: 'quit' });
    expect(manager.isActiveWorkQuitConfirmed()).toBe(true);
    manager.cancelExplicitQuit();
    expect(manager.isActiveWorkQuitConfirmed()).toBe(false);
  });
});
