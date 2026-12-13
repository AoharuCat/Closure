/**
 * Parent-window sheet binding helpers for native Electron open/save dialogs.
 *
 * On macOS (`darwin`), passing the owning `BrowserWindow` to `dialog.showOpenDialog` /
 * `dialog.showSaveDialog` presents the picker as an attached native window sheet rather than
 * a detached floating modal that can fall behind the window or block Dock activation.
 */

import {
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type OpenDialogReturnValue,
  type SaveDialogOptions,
  type SaveDialogReturnValue,
} from 'electron';

type DialogEventLike = Pick<IpcMainInvokeEvent, 'sender'> | null | undefined;
type MainWindowGetter = () => BrowserWindow | null;

let defaultMainWindowGetter: MainWindowGetter | null = null;

/** Register the main window getter once from `main/index.ts` as fallback for dialog ownership. */
export function setDefaultDialogMainWindowGetter(getter: MainWindowGetter | null): void {
  defaultMainWindowGetter = getter;
}

function isLiveWindow(win: BrowserWindow | null | undefined): win is BrowserWindow {
  return Boolean(win && (typeof win.isDestroyed !== 'function' || !win.isDestroyed()));
}

/**
 * Resolves the owning `BrowserWindow` for an IPC-triggered native dialog:
 * 1. `BrowserWindow.fromWebContents(event.sender)` (exact invoking window)
 * 2. Explicit `fallbackGetMainWindow()` or registered `defaultMainWindowGetter()`
 * 3. `BrowserWindow.getFocusedWindow()` (best-effort)
 *
 * Returns `undefined` safely in headless unit-test environments without live windows.
 */
export function resolveDialogOwnerWindow(
  event?: DialogEventLike,
  fallbackGetMainWindow?: MainWindowGetter,
  deps?: {
    readonly fromWebContents?: (wc: IpcMainInvokeEvent['sender']) => BrowserWindow | null;
    readonly getFocusedWindow?: () => BrowserWindow | null;
  },
): BrowserWindow | undefined {
  let fromWc = deps?.fromWebContents;
  if (!fromWc) {
    try {
      if (typeof BrowserWindow?.fromWebContents === 'function') {
        fromWc = (wc: IpcMainInvokeEvent['sender']) => BrowserWindow.fromWebContents(wc);
      }
    } catch {
      // Minimal Electron test mocks may omit `BrowserWindow` altogether.
    }
  }

  if (event?.sender && fromWc) {
    try {
      const senderWin = fromWc(event.sender);
      if (isLiveWindow(senderWin)) return senderWin;
    } catch {
      // Headless / mocked sender objects may not be real WebContents instances.
    }
  }

  const getter = fallbackGetMainWindow ?? defaultMainWindowGetter;
  if (getter) {
    try {
      const mainWin = getter();
      if (isLiveWindow(mainWin)) return mainWin;
    } catch {
      // Ignore getter errors
    }
  }

  let getFocused = deps?.getFocusedWindow;
  if (!getFocused) {
    try {
      if (typeof BrowserWindow?.getFocusedWindow === 'function') {
        getFocused = () => BrowserWindow.getFocusedWindow();
      }
    } catch {
      // Minimal Electron test mocks may omit `BrowserWindow` altogether.
    }
  }
  if (getFocused) {
    try {
      const focused = getFocused();
      if (isLiveWindow(focused)) return focused;
    } catch {
      // Ignore
    }
  }

  return undefined;
}

/**
 * Opens an Electron open-file/directory dialog attached to the invoking window when available.
 */
export function showOpenDialogForEvent(
  event: DialogEventLike,
  options: OpenDialogOptions,
  deps?: {
    readonly dialogApi?: Pick<typeof dialog, 'showOpenDialog'>;
    readonly resolveOwner?: (ev?: DialogEventLike) => BrowserWindow | undefined;
  },
): Promise<OpenDialogReturnValue> {
  const api = deps?.dialogApi ?? dialog;
  const owner = deps?.resolveOwner ? deps.resolveOwner(event) : resolveDialogOwnerWindow(event);
  return owner ? api.showOpenDialog(owner, options) : api.showOpenDialog(options);
}

/**
 * Opens an Electron save-file dialog attached to the invoking window when available.
 */
export function showSaveDialogForEvent(
  event: DialogEventLike,
  options: SaveDialogOptions,
  deps?: {
    readonly dialogApi?: Pick<typeof dialog, 'showSaveDialog'>;
    readonly resolveOwner?: (ev?: DialogEventLike) => BrowserWindow | undefined;
  },
): Promise<SaveDialogReturnValue> {
  const api = deps?.dialogApi ?? dialog;
  const owner = deps?.resolveOwner ? deps.resolveOwner(event) : resolveDialogOwnerWindow(event);
  return owner ? api.showSaveDialog(owner, options) : api.showSaveDialog(options);
}
