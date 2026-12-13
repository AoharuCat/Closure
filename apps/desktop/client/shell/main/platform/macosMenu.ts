/**
 * Native macOS 6-bar Electron Application Menu template builder.
 *
 * Strictly zero hardcoded user-visible strings: every label comes from the
 * 10-locale `APP_MENU_LABELS` table in `appMenu.ts`.
 */
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import type { AppMenuLabels } from '../appMenu';

export type MacosEditHistoryAction = 'undo' | 'redo';

type EditMenuUndoRedoTarget = {
  undo?: () => void;
  redo?: () => void;
};

type EditMenuWebContentsLike = EditMenuUndoRedoTarget & {
  isDevToolsFocused?: () => boolean;
  getType?: () => string;
  devToolsWebContents?: (EditMenuUndoRedoTarget & { isDestroyed?: () => boolean }) | null;
};

type EditMenuWindowLike = {
  webContents?: EditMenuWebContentsLike;
};

export interface BuildMacosApplicationMenuOptions {
  readonly labels: AppMenuLabels;
  readonly appName?: string;
  readonly isDev?: boolean;
  readonly onOpenSettings?: () => void;
  readonly onOpenHelp?: () => void;
  readonly onMenuEditAction?: (action: MacosEditHistoryAction) => void;
  readonly getMainWindow?: () => BrowserWindow | null;
}

function dispatchEditHistoryMenuClick(
  action: MacosEditHistoryAction,
  focusedWin: EditMenuWindowLike | undefined,
  options: Pick<BuildMacosApplicationMenuOptions, 'onMenuEditAction' | 'getMainWindow'>,
): void {
  const mainWin = options.getMainWindow?.() ?? null;
  const targetWin = focusedWin ?? mainWin ?? undefined;
  const wc = targetWin?.webContents;
  const devToolsFocused = typeof wc?.isDevToolsFocused === 'function' && wc.isDevToolsFocused();

  if (devToolsFocused) {
    const devToolsWc = wc?.devToolsWebContents;
    if (devToolsWc && !(typeof devToolsWc.isDestroyed === 'function' && devToolsWc.isDestroyed())) {
      devToolsWc[action]?.();
    }
    return;
  }

  const isDevToolsWindow = typeof wc?.getType === 'function' && wc.getType() === 'devtools';
  const isMainWindow =
    !mainWin || !focusedWin || focusedWin === (mainWin as unknown as EditMenuWindowLike);

  if (options.onMenuEditAction && isMainWindow && !isDevToolsWindow) {
    options.onMenuEditAction(action);
    return;
  }

  if (isDevToolsWindow || !isMainWindow) {
    wc?.[action]?.();
  }
}

/**
 * Build the localized 6-bar macOS native Application Menu:
 * App (Closure) / File / Edit / View / Window / Help.
 */
export function buildMacosApplicationMenuTemplate(
  options: BuildMacosApplicationMenuOptions,
): MenuItemConstructorOptions[] {
  const { labels, isDev = false } = options;

  const appMenu: MenuItemConstructorOptions = {
    label: options.appName ?? 'Closure',
    submenu: [
      { role: 'about', label: labels.appAbout },
      { type: 'separator' },
      {
        label: labels.appSettings,
        accelerator: 'Command+,',
        ...(options.onOpenSettings ? { click: options.onOpenSettings } : {}),
      },
      { type: 'separator' },
      { role: 'services', label: labels.appServices },
      { type: 'separator' },
      { role: 'hide', label: labels.appHide },
      { role: 'hideOthers', label: labels.appHideOthers },
      { role: 'unhide', label: labels.appShowAll },
      { type: 'separator' },
      { role: 'quit', label: labels.appQuit },
    ],
  };

  // Close Window uses Shift+Command+W so native macOS menu NEVER hijacks Cmd+W (Close Tab).
  const fileMenu: MenuItemConstructorOptions = {
    label: labels.file,
    submenu: [
      {
        label: labels.closeWindow,
        accelerator: 'Shift+Command+W',
        click: (_item, win) => {
          win?.close();
        },
      },
    ],
  };

  const undoRedoItems: MenuItemConstructorOptions[] = options.onMenuEditAction
    ? [
        {
          label: labels.undo,
          accelerator: 'Command+Z',
          click: (_item, focusedWin) =>
            dispatchEditHistoryMenuClick(
              'undo',
              focusedWin as EditMenuWindowLike | undefined,
              options,
            ),
        },
        {
          label: labels.redo,
          accelerator: 'Shift+Command+Z',
          click: (_item, focusedWin) =>
            dispatchEditHistoryMenuClick(
              'redo',
              focusedWin as EditMenuWindowLike | undefined,
              options,
            ),
        },
      ]
    : [
        { role: 'undo', label: labels.undo },
        { role: 'redo', label: labels.redo },
      ];

  const editMenu: MenuItemConstructorOptions = {
    label: labels.edit,
    submenu: [
      ...undoRedoItems,
      { type: 'separator' },
      { role: 'cut', label: labels.cut },
      { role: 'copy', label: labels.copy },
      { role: 'paste', label: labels.paste },
      { role: 'pasteAndMatchStyle', label: labels.pasteAndMatchStyle },
      { role: 'delete', label: labels.delete },
      { type: 'separator' },
      { role: 'selectAll', label: labels.selectAll },
    ],
  };

  const viewMenu: MenuItemConstructorOptions = {
    label: labels.view,
    submenu: [
      ...(isDev
        ? ([
            { role: 'reload', label: labels.reload },
            { role: 'forceReload', label: labels.forceReload },
            { role: 'toggleDevTools', label: labels.toggleDevTools },
            { type: 'separator' },
          ] as MenuItemConstructorOptions[])
        : []),
      { role: 'resetZoom', label: labels.resetZoom },
      { role: 'zoomIn', label: labels.zoomIn },
      { role: 'zoomOut', label: labels.zoomOut },
      { type: 'separator' },
      { role: 'togglefullscreen', label: labels.toggleFullScreen },
    ],
  };

  const windowMenu: MenuItemConstructorOptions = {
    label: labels.window,
    submenu: [
      { role: 'minimize', label: labels.minimize },
      { role: 'zoom', label: labels.zoom },
      { type: 'separator' },
      { role: 'front', label: labels.bringAllToFront },
      { type: 'separator' },
      { role: 'window', label: labels.window },
    ],
  };

  const helpMenu: MenuItemConstructorOptions = {
    role: 'help',
    label: labels.help,
    submenu: [
      {
        label: labels.documentation,
        ...(options.onOpenHelp ? { click: options.onOpenHelp } : {}),
      },
    ],
  };

  return [appMenu, fileMenu, editMenu, viewMenu, windowMenu, helpMenu];
}
