import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const { handle, on, app, nativeTheme, shell, menuBuildFromTemplate, menuSetApplicationMenu } =
  vi.hoisted(() => ({
    handle: vi.fn(),
    on: vi.fn(),
    app: {
      getPath: vi.fn(() => `${process.cwd()}/test-tmp-macos-menu-win/userData`),
      getLocale: vi.fn(() => 'en-US'),
      isPackaged: false,
    },
    nativeTheme: {
      prefersReducedTransparency: false,
      shouldUseDarkColors: false,
      on: vi.fn(),
    },
    shell: {
      showItemInFolder: vi.fn(),
      openPath: vi.fn(),
      openExternal: vi.fn(),
    },
    menuBuildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => ({ template })),
    menuSetApplicationMenu: vi.fn(),
  }));

vi.mock('electron', () => ({
  ipcMain: { handle, on },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  app,
  nativeTheme,
  BrowserWindow: { fromWebContents: vi.fn() },
  Menu: { buildFromTemplate: menuBuildFromTemplate, setApplicationMenu: menuSetApplicationMenu },
  shell,
  screen: { getAllDisplays: vi.fn(() => []) },
}));

const TEST_ROOT = path.join(process.cwd(), 'test-tmp-macos-menu-win');
vi.spyOn(os, 'homedir').mockReturnValue(TEST_ROOT);

import {
  APP_MENU_LABELS,
  APP_MENU_SUPPORTED_LOCALES,
  buildApplicationMenuTemplate,
  setApplicationMenuCallbacks,
} from '../main/appMenu';
import { registerConfigIpc } from '../main/ipc/configIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerWindowIpc } from '../main/ipc/windowIpc';
import {
  APP_MENU_ACTION_CHANNEL,
  WINDOW_FULLSCREEN_CHANGED_CHANNEL,
  attachMacosFullScreenSync,
  createAppMenuCallbacks,
  dispatchAppMenuAction,
  resolveMacosWindowChromeOptions,
  shouldAllowRendererShortcutInBeforeInput,
} from '../main/platform/macosWindow';
import {
  _resetWindowMaterialWatcherForTest,
  applyWindowMaterialFromPrefs,
} from '../main/windowMaterialRuntime';
import { trackWindowState } from '../main/windowState';

function makeMainFrameEvent(senderId = 1) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function makeSubframeEvent(senderId = 1) {
  const mainFrame = { isDestroyed: () => false };
  const childFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: childFrame,
  };
}

describe('macOS native 6-bar ApplicationMenu across all 10 locales', () => {
  it('builds complete 6-bar localized macOS menu with zero hardcoded labels across all 10 locales', () => {
    expect(APP_MENU_SUPPORTED_LOCALES).toHaveLength(10);

    for (const locale of APP_MENU_SUPPORTED_LOCALES) {
      const labels = APP_MENU_LABELS[locale];
      const onOpenSettings = vi.fn();
      const onOpenHelp = vi.fn();
      const onMenuEditAction = vi.fn();

      const template = buildApplicationMenuTemplate({
        locale,
        platform: 'darwin',
        isDev: true,
        onOpenSettings,
        onOpenHelp,
        onMenuEditAction,
      });

      expect(template).toHaveLength(6);
      expect(template.map((m) => m.label)).toEqual([
        'Closure',
        labels.file,
        labels.edit,
        labels.view,
        labels.window,
        labels.help,
      ]);

      // 1. App menu: about, Settings (Cmd+,), services, hide/hideOthers/unhide, quit
      const appSub = template[0]!.submenu as MenuItemConstructorOptions[];
      const settingsItem = appSub.find((i) => i.label === labels.appSettings);
      expect(settingsItem).toBeDefined();
      expect(settingsItem?.accelerator).toBe('Command+,');
      settingsItem?.click?.({} as never, undefined, {} as never);
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
      expect(appSub.some((i) => i.role === 'services' && i.label === labels.appServices)).toBe(
        true,
      );
      expect(appSub.some((i) => i.role === 'about' && i.label === labels.appAbout)).toBe(true);
      expect(appSub.some((i) => i.role === 'quit' && i.label === labels.appQuit)).toBe(true);

      // 2. File menu: Shift+Command+W (never hijacks Cmd+W via role:'close')
      const fileSub = template[1]!.submenu as MenuItemConstructorOptions[];
      const closeWinItem = fileSub.find((i) => i.label === labels.closeWindow);
      expect(closeWinItem).toBeDefined();
      expect(closeWinItem?.role).toBeUndefined();
      expect(closeWinItem?.accelerator).toBe('Shift+Command+W');
      const closeSpy = vi.fn();
      closeWinItem?.click?.({} as never, { close: closeSpy } as never, {} as never);
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // 3. Edit menu: native cut/copy/paste/pasteAndMatchStyle/delete/selectAll preserved
      const editSub = template[2]!.submenu as MenuItemConstructorOptions[];
      for (const role of [
        'cut',
        'copy',
        'paste',
        'pasteAndMatchStyle',
        'delete',
        'selectAll',
      ] as const) {
        expect(
          editSub.some((i) => i.role === role),
          `${locale} missing edit role ${role}`,
        ).toBe(true);
      }

      // 4. Window menu: minimize, zoom, front, role:'window'
      const windowSub = template[4]!.submenu as MenuItemConstructorOptions[];
      for (const role of ['minimize', 'zoom', 'front', 'window'] as const) {
        expect(
          windowSub.some((i) => i.role === role),
          `${locale} missing window role ${role}`,
        ).toBe(true);
      }

      // 5. Help menu wired to onOpenHelp
      const helpSub = template[5]!.submenu as MenuItemConstructorOptions[];
      const docItem = helpSub.find((i) => i.label === labels.documentation);
      docItem?.click?.({} as never, undefined, {} as never);
      expect(onOpenHelp).toHaveBeenCalledTimes(1);
    }
  });

  it('routes Edit Undo/Redo to onMenuEditAction in main window content and to devToolsWebContents when DevTools is focused (never mainWin.webContents)', () => {
    const onMenuEditAction = vi.fn();
    const devToolsWebContents = {
      isDestroyed: vi.fn(() => false),
      undo: vi.fn(),
      redo: vi.fn(),
    };
    const mainWin = {
      webContents: {
        isDevToolsFocused: vi.fn(() => false),
        getType: vi.fn(() => 'window'),
        devToolsWebContents,
        undo: vi.fn(),
        redo: vi.fn(),
      },
    };
    const template = buildApplicationMenuTemplate({
      locale: 'en-US',
      platform: 'darwin',
      onMenuEditAction,
      getMainWindow: () => mainWin as never,
    });
    const editSub = template[2]!.submenu as MenuItemConstructorOptions[];
    const undoItem = editSub.find((i) => i.accelerator === 'Command+Z')!;
    const redoItem = editSub.find((i) => i.accelerator === 'Shift+Command+Z')!;

    // Focused in main window content -> dispatches to renderer bridge
    undoItem.click?.({} as never, mainWin as never, {} as never);
    redoItem.click?.({} as never, mainWin as never, {} as never);
    expect(onMenuEditAction).toHaveBeenNthCalledWith(1, 'undo');
    expect(onMenuEditAction).toHaveBeenNthCalledWith(2, 'redo');
    expect(mainWin.webContents.undo).not.toHaveBeenCalled();
    expect(mainWin.webContents.redo).not.toHaveBeenCalled();
    expect(devToolsWebContents.undo).not.toHaveBeenCalled();
    expect(devToolsWebContents.redo).not.toHaveBeenCalled();

    // Focused in docked DevTools inside main window -> routes to devToolsWebContents, NEVER mainWin.webContents!
    onMenuEditAction.mockClear();
    mainWin.webContents.isDevToolsFocused.mockReturnValue(true);
    undoItem.click?.({} as never, mainWin as never, {} as never);
    redoItem.click?.({} as never, mainWin as never, {} as never);
    expect(onMenuEditAction).not.toHaveBeenCalled();
    expect(devToolsWebContents.undo).toHaveBeenCalledTimes(1);
    expect(devToolsWebContents.redo).toHaveBeenCalledTimes(1);
    expect(mainWin.webContents.undo).not.toHaveBeenCalled();
    expect(mainWin.webContents.redo).not.toHaveBeenCalled();

    // Focused in standalone undocked DevTools (focusedWin === undefined) -> still routes to devToolsWebContents!
    devToolsWebContents.undo.mockClear();
    devToolsWebContents.redo.mockClear();
    undoItem.click?.({} as never, undefined, {} as never);
    redoItem.click?.({} as never, undefined, {} as never);
    expect(devToolsWebContents.undo).toHaveBeenCalledTimes(1);
    expect(devToolsWebContents.redo).toHaveBeenCalledTimes(1);
    expect(mainWin.webContents.undo).not.toHaveBeenCalled();
    expect(mainWin.webContents.redo).not.toHaveBeenCalled();

    // Focused in separate DevTools window object -> routes to that window's webContents, NEVER mainWin.webContents
    const otherWin = {
      webContents: {
        isDevToolsFocused: () => false,
        getType: () => 'devtools',
        undo: vi.fn(),
        redo: vi.fn(),
      },
    };
    undoItem.click?.({} as never, otherWin as never, {} as never);
    expect(onMenuEditAction).not.toHaveBeenCalled();
    expect(otherWin.webContents.undo).toHaveBeenCalledTimes(1);
    expect(mainWin.webContents.undo).not.toHaveBeenCalled();

    // Without onMenuEditAction callback -> keeps native Electron undo/redo roles
    const defaultTemplate = buildApplicationMenuTemplate({ locale: 'en-US', platform: 'darwin' });
    const defaultEditSub = defaultTemplate[2]!.submenu as MenuItemConstructorOptions[];
    expect(defaultEditSub.some((i) => i.role === 'undo')).toBe(true);
    expect(defaultEditSub.some((i) => i.role === 'redo')).toBe(true);
  });

  it('recreates main window and dispatches open-settings / open-help after did-finish-load when Dock-resident (mainWindow === null)', () => {
    let currentWin: {
      isDestroyed: () => boolean;
      show: ReturnType<typeof vi.fn>;
      focus: ReturnType<typeof vi.fn>;
      webContents: {
        isDestroyed: () => boolean;
        once: ReturnType<typeof vi.fn>;
        send: ReturnType<typeof vi.fn>;
      };
    } | null = null;
    const didFinishLoadCbs: Array<() => void> = [];
    const focusApp = vi.fn();
    const createWindow = vi.fn(() => {
      currentWin = {
        isDestroyed: () => false,
        show: vi.fn(),
        focus: vi.fn(),
        webContents: {
          isDestroyed: () => false,
          once: vi.fn((ev: string, cb: () => void) => {
            if (ev === 'did-finish-load') didFinishLoadCbs.push(cb);
          }),
          send: vi.fn(),
        },
      };
    });

    const callbacks = createAppMenuCallbacks({
      getMainWindow: () => currentWin as never,
      createWindow,
      canRecreateWindow: () => true,
      focusApp,
    });

    // Click Cmd+, while Dock-resident (mainWindow === null) -> recreates window and waits for did-finish-load
    callbacks.onOpenSettings();
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(focusApp).toHaveBeenCalledTimes(1);
    expect(currentWin!.webContents.send).not.toHaveBeenCalled();
    expect(didFinishLoadCbs).toHaveLength(1);

    // Renderer finishes loading -> menu action dispatched!
    didFinishLoadCbs[0]!();
    expect(currentWin!.webContents.send).toHaveBeenCalledExactlyOnceWith(
      APP_MENU_ACTION_CHANNEL,
      'open-settings',
    );

    // Once window is alive, Help dispatches immediately without recreating
    callbacks.onOpenHelp();
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(currentWin!.webContents.send).toHaveBeenLastCalledWith(
      APP_MENU_ACTION_CHANNEL,
      'open-help',
    );

    // When canRecreateWindow() is false (shutdown/background), does not recreate
    currentWin = null;
    createWindow.mockClear();
    const blocked = createAppMenuCallbacks({
      getMainWindow: () => null,
      createWindow,
      canRecreateWindow: () => false,
    });
    blocked.onOpenSettings();
    expect(createWindow).not.toHaveBeenCalled();
  });

  it('preserves Cmd+, and Help menu callbacks via setApplicationMenuCallbacks when user switches locale via config:save-user-preferences', async () => {
    rmBestEffort(TEST_ROOT);
    mkdirSync(TEST_ROOT, { recursive: true });
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      handle.mockReset();
      menuBuildFromTemplate.mockClear();
      const onOpenSettings = vi.fn();
      const onOpenHelp = vi.fn();
      setApplicationMenuCallbacks({ onOpenSettings, onOpenHelp });
      registerConfigIpc();
      const saveHandler = handle.mock.calls.find(
        ([ch]) => ch === 'config:save-user-preferences',
      )?.[1];
      expect(saveHandler).toBeTypeOf('function');

      await saveHandler(makeMainFrameEvent(), { theme: 'system', locale: 'ja-JP' });
      expect(menuBuildFromTemplate).toHaveBeenCalledTimes(1);
      const rebuilt = menuBuildFromTemplate.mock.calls[0]![0] as MenuItemConstructorOptions[];
      const appSub = rebuilt[0]!.submenu as MenuItemConstructorOptions[];
      const helpSub = rebuilt[5]!.submenu as MenuItemConstructorOptions[];
      appSub
        .find((i) => i.accelerator === 'Command+,')
        ?.click?.({} as never, undefined, {} as never);
      helpSub[0]?.click?.({} as never, undefined, {} as never);
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
      expect(onOpenHelp).toHaveBeenCalledTimes(1);
    } finally {
      setApplicationMenuCallbacks(undefined);
      Object.defineProperty(process, 'platform', originalPlatform);
      rmBestEffort(TEST_ROOT);
    }
  });
});

describe('macOS window chrome, fullscreen sync, before-input-event, and windowIpc guards', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

  beforeEach(() => {
    rmBestEffort(TEST_ROOT);
    mkdirSync(TEST_ROOT, { recursive: true });
    handle.mockReset();
    on.mockReset();
    shell.openPath.mockReset();
    nativeTheme.shouldUseDarkColors = false;
    nativeTheme.prefersReducedTransparency = false;
    _resetWindowMaterialWatcherForTest();
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    revokePath(TEST_ROOT);
    rmBestEffort(TEST_ROOT);
  });

  it('resolves hiddenInset trafficLightPosition { x: 14, y: 13 } on darwin and frame: false on win32/linux', () => {
    expect(resolveMacosWindowChromeOptions('darwin')).toEqual({
      frame: true,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 14, y: 13 },
    });
    expect(resolveMacosWindowChromeOptions('win32')).toEqual({ frame: false });
    expect(resolveMacosWindowChromeOptions('linux')).toEqual({ frame: false });
  });

  it('syncs enter-full-screen / leave-full-screen to renderer on darwin only and cleans up on detach', () => {
    const listeners = new Map<string, Array<() => void>>();
    const send = vi.fn();
    let destroyed = false;
    const fakeWin = {
      isDestroyed: () => destroyed,
      on: vi.fn((ev: string, fn: () => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      }),
      removeListener: vi.fn((ev: string, fn: () => void) => {
        const list = listeners.get(ev);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      }),
      webContents: {
        isDestroyed: () => false,
        send,
      },
    };

    // Windows is a no-op
    const detachWin = attachMacosFullScreenSync(fakeWin as never, 'win32');
    expect(fakeWin.on).not.toHaveBeenCalled();
    detachWin();

    // macOS attaches both listeners and broadcasts state
    const detachMac = attachMacosFullScreenSync(fakeWin as never, 'darwin');
    expect(listeners.get('enter-full-screen')).toHaveLength(1);
    expect(listeners.get('leave-full-screen')).toHaveLength(1);

    listeners.get('enter-full-screen')![0]!();
    listeners.get('leave-full-screen')![0]!();
    expect(send).toHaveBeenNthCalledWith(1, WINDOW_FULLSCREEN_CHANGED_CHANNEL, true);
    expect(send).toHaveBeenNthCalledWith(2, WINDOW_FULLSCREEN_CHANGED_CHANNEL, false);

    // Destroyed window skips send
    send.mockClear();
    destroyed = true;
    listeners.get('enter-full-screen')![0]!();
    expect(send).not.toHaveBeenCalled();

    detachMac();
    expect(listeners.get('enter-full-screen')).toHaveLength(0);
    expect(listeners.get('leave-full-screen')).toHaveLength(0);
  });

  it('dispatches app:menu-action safely only to live windows', () => {
    const send = vi.fn();
    const liveWin = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } };
    dispatchAppMenuAction(liveWin as never, 'open-settings');
    expect(send).toHaveBeenCalledWith(APP_MENU_ACTION_CHANNEL, 'open-settings');

    send.mockClear();
    dispatchAppMenuAction(null, 'open-help');
    dispatchAppMenuAction(
      { isDestroyed: () => true, webContents: { isDestroyed: () => false, send } } as never,
      'undo',
    );
    dispatchAppMenuAction(
      { isDestroyed: () => false, webContents: { isDestroyed: () => true, send } } as never,
      'redo',
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('allows Cmd+N, Cmd+W, Cmd+Shift+T, and Ctrl+Tab through before-input-event on darwin without changing win32', () => {
    expect(
      shouldAllowRendererShortcutInBeforeInput({ meta: true, control: false, key: 'n' }, 'darwin'),
    ).toBe(true);
    expect(
      shouldAllowRendererShortcutInBeforeInput({ meta: true, control: false, key: 'w' }, 'darwin'),
    ).toBe(true);
    expect(
      shouldAllowRendererShortcutInBeforeInput(
        { meta: true, control: false, shift: true, key: 'T' },
        'darwin',
      ),
    ).toBe(true);
    expect(
      shouldAllowRendererShortcutInBeforeInput(
        { meta: true, control: false, shift: true, key: 't' },
        'darwin',
      ),
    ).toBe(true);
    expect(
      shouldAllowRendererShortcutInBeforeInput(
        { meta: false, control: true, key: 'Tab' },
        'darwin',
      ),
    ).toBe(true);
    expect(
      shouldAllowRendererShortcutInBeforeInput(
        { meta: false, control: true, shift: true, key: 'Tab' },
        'darwin',
      ),
    ).toBe(true);
    expect(
      shouldAllowRendererShortcutInBeforeInput({ meta: true, control: false, key: 'q' }, 'darwin'),
    ).toBe(false);
    expect(
      shouldAllowRendererShortcutInBeforeInput({ meta: false, control: false, key: 'w' }, 'darwin'),
    ).toBe(false);

    // Non-darwin preserves legacy behavior
    expect(
      shouldAllowRendererShortcutInBeforeInput({ meta: false, control: true, key: 'w' }, 'win32'),
    ).toBe(false);
    expect(
      shouldAllowRendererShortcutInBeforeInput({ meta: false, control: true, key: 'Tab' }, 'win32'),
    ).toBe(false);
  });

  it('enforces main-frame guard on window:is-full-screen and blocks macOS executable bundles in shell:open-path', async () => {
    const fakeWin = {
      isMaximized: vi.fn(() => false),
      isFullScreen: vi.fn(() => true),
      minimize: vi.fn(),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
      close: vi.fn(),
    };
    registerWindowIpc(() => fakeWin as never);

    // 1. window:is-full-screen
    const isFullScreenHandler = handle.mock.calls.find(
      ([ch]) => ch === 'window:is-full-screen',
    )?.[1];
    expect(isFullScreenHandler).toBeTypeOf('function');
    expect(() => isFullScreenHandler(makeSubframeEvent())).toThrow('native IPC: untrusted-frame');
    expect(await isFullScreenHandler(makeMainFrameEvent())).toBe(true);
    fakeWin.isFullScreen.mockReturnValueOnce(false);
    expect(await isFullScreenHandler(makeMainFrameEvent())).toBe(false);

    // 2. shell:open-path rejects .app / .workflow bundles even inside allowed revealable root
    const openPathListener = on.mock.calls.find(([ch]) => ch === 'shell:open-path')?.[1];
    expect(openPathListener).toBeTypeOf('function');

    allowPath(TEST_ROOT);
    const appBundleDir = path.join(TEST_ROOT, 'Evil.app');
    const workflowBundleDir = path.join(TEST_ROOT, 'AutoRun.workflow');
    const normalDir = path.join(TEST_ROOT, 'chapters');
    mkdirSync(appBundleDir, { recursive: true });
    mkdirSync(workflowBundleDir, { recursive: true });
    mkdirSync(normalDir, { recursive: true });

    openPathListener(makeMainFrameEvent(), appBundleDir);
    openPathListener(makeMainFrameEvent(), workflowBundleDir);
    expect(shell.openPath).not.toHaveBeenCalled();

    openPathListener(makeMainFrameEvent(), normalDir);
    expect(shell.openPath).toHaveBeenCalledTimes(1);
  });

  it('uses #1a1c1b when switching macOS vibrancy back to none in dark mode and skips saving windowState while fullscreen', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    nativeTheme.shouldUseDarkColors = true;
    const matWin = {
      setBackgroundColor: vi.fn(),
      setBackgroundMaterial: vi.fn(),
      setVibrancy: vi.fn(),
      isDestroyed: vi.fn(() => false),
      webContents: { send: vi.fn() },
    };

    applyWindowMaterialFromPrefs(matWin, {
      theme: 'dark',
      locale: 'en-US',
      windowMaterial: 'vibrancy-window',
    });
    expect(matWin.setVibrancy).toHaveBeenCalledWith('under-window');

    applyWindowMaterialFromPrefs(matWin, {
      theme: 'dark',
      locale: 'en-US',
      windowMaterial: 'none',
    });
    expect(matWin.setVibrancy).toHaveBeenLastCalledWith(null);
    expect(matWin.setBackgroundColor).toHaveBeenLastCalledWith('#1a1c1b');

    // trackWindowState skips saving bounds while fullscreen
    const closeListeners: Array<() => void> = [];
    const getNormalBounds = vi.fn(() => ({ x: 10, y: 20, width: 1200, height: 800 }));
    const fsWin = {
      isDestroyed: () => false,
      isFullScreen: () => true,
      isMaximized: () => false,
      getNormalBounds,
      on: (ev: string, fn: () => void) => {
        if (ev === 'close') closeListeners.push(fn);
      },
    };
    trackWindowState(fsWin as never);
    closeListeners[0]!();
    expect(getNormalBounds).not.toHaveBeenCalled();
  });
});
