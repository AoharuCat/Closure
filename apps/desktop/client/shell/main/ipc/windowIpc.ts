import { shell, type BrowserWindow } from 'electron';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  CLOSE_BEHAVIOR_DEFAULT,
  SHOW_TRAY_ICON_DEFAULT,
  hasDangerousMacosBundleSegment,
  isValidCloseRequestAction,
  type ResolveCloseRequestInput,
  type ResolveCloseRequestResult,
  type TrayActivityPayload,
  type WindowTrayState,
} from '@closure/shared-contracts';
import { defineGuardedIpcDomain, registerGuardedIpcOn } from '../security/guardedIpc';
import { assertRevealablePath } from '@closure/shell-core/core/pathGuard';
import { readUserPreferencesFromDisk } from '../config/userPreferencesStore';
import { getLogger } from '@closure/shell-core/logger';
import {
  computeWindowMaterialState,
  installReducedTransparencyWatcher,
} from '../windowMaterialRuntime';

export interface WindowTrayIpcController {
  resolveCloseRequest(input: ResolveCloseRequestInput): ResolveCloseRequestResult;
  setRendererActivity(activity: TrayActivityPayload): void;
  getState(): WindowTrayState;
}

const linuxOpenHint = (capability: string) =>
  process.platform === 'linux'
    ? `Linux ${capability} failed; ensure xdg-open and a desktop handler are installed (headless sessions cannot launch GUI apps).`
    : undefined;

export async function handleShellShowItemInFolder(fullPath: string): Promise<void> {
  if (typeof fullPath !== 'string' || fullPath.length === 0) return;
  if (!path.isAbsolute(fullPath)) return;
  try {
    assertRevealablePath(fullPath);
  } catch {
    return;
  }
  if (!existsSync(fullPath)) return;
  const openParentFallback = async (): Promise<void> => {
    const parentDir = path.dirname(fullPath);
    try {
      const parentSt = lstatSync(parentDir);
      if (parentSt.isSymbolicLink() || !parentSt.isDirectory())
        throw new Error('parent-directory-not-regular-directory');
      const realParent = realpathSync.native(parentDir);
      assertRevealablePath(realParent);
      const realParentSt = lstatSync(realParent);
      if (realParentSt.isSymbolicLink() || !realParentSt.isDirectory())
        throw new Error('parent-directory-not-regular-directory');
      const fallbackErr = await shell.openPath(realParent);
      if (typeof fallbackErr === 'string' && fallbackErr.length > 0) {
        getLogger().warn(
          {
            channel: 'shell:show-item-in-folder',
            platform: process.platform,
            err: fallbackErr,
            hint: linuxOpenHint('parent-directory fallback'),
          },
          'windowIpc: Linux parent-directory fallback shell.openPath returned error',
        );
      }
    } catch (fallbackThrow) {
      getLogger().warn(
        {
          channel: 'shell:show-item-in-folder',
          platform: process.platform,
          err: fallbackThrow instanceof Error ? fallbackThrow.message : String(fallbackThrow),
          hint: linuxOpenHint('parent-directory fallback'),
        },
        'windowIpc: Linux parent-directory fallback shell.openPath threw',
      );
    }
  };
  if (process.platform === 'linux' && !process.env.DBUS_SESSION_BUS_ADDRESS?.trim()) {
    getLogger().warn(
      {
        channel: 'shell:show-item-in-folder',
        platform: process.platform,
        err: 'DBUS_SESSION_BUS_ADDRESS unavailable',
        hint: linuxOpenHint('file-manager reveal'),
      },
      'windowIpc: Linux D-Bus session unavailable; falling back to parent directory',
    );
    await openParentFallback();
    return;
  }
  try {
    shell.showItemInFolder(fullPath);
  } catch (err) {
    getLogger().warn(
      {
        channel: 'shell:show-item-in-folder',
        platform: process.platform,
        err: err instanceof Error ? err.message : String(err),
        hint: linuxOpenHint('file-manager reveal'),
      },
      'windowIpc: shell.showItemInFolder failed',
    );
    if (process.platform === 'linux') await openParentFallback();
  }
}

export async function handleShellOpenPath(
  fullPath: string,
): Promise<{ ok: boolean; error?: string }> {
  if (typeof fullPath !== 'string' || fullPath.length === 0)
    return { ok: false, error: 'invalid-path' };
  if (!path.isAbsolute(fullPath)) return { ok: false, error: 'path-not-absolute' };
  try {
    assertRevealablePath(fullPath);
    if (hasDangerousMacosBundleSegment(fullPath))
      return { ok: false, error: 'dangerous-macos-bundle' };
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isDirectory())
      return { ok: false, error: 'not-regular-directory' };
    const realPath = realpathSync.native(fullPath);
    assertRevealablePath(realPath);
    if (hasDangerousMacosBundleSegment(realPath))
      return { ok: false, error: 'dangerous-macos-bundle' };
    const realSt = lstatSync(realPath);
    if (realSt.isSymbolicLink() || !realSt.isDirectory())
      return { ok: false, error: 'not-regular-directory' };
    const errMsg = await shell.openPath(realPath);
    if (typeof errMsg === 'string' && errMsg.length > 0) {
      getLogger().warn(
        {
          channel: 'shell:open-path',
          platform: process.platform,
          err: errMsg,
          hint: linuxOpenHint('openPath'),
        },
        'windowIpc: shell.openPath returned error',
      );
      return { ok: false, error: errMsg };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      {
        channel: 'shell:open-path',
        platform: process.platform,
        err: msg,
        hint: linuxOpenHint('openPath'),
      },
      'windowIpc: shell:open-path rejected or failed',
    );
    return { ok: false, error: msg };
  }
}

export async function handleShellOpenExternal(url: string): Promise<void> {
  if (typeof url !== 'string') return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== 'https:') return;
  try {
    await shell.openExternal(parsed.toString());
  } catch (err) {
    getLogger().warn(
      {
        channel: 'shell:open-external',
        platform: process.platform,
        err: err instanceof Error ? err.message : String(err),
        hint: linuxOpenHint('openExternal'),
      },
      'windowIpc: shell.openExternal failed',
    );
  }
}

/**
 * Window IPC is registered once for the app lifetime. The active window is
 * resolved lazily via `getWin` so a recreated window (macOS dock re-activate)
 * is picked up without re-registering handlers — re-registering the same
 * channel throws "Attempted to register a second handler".
 */
export function registerWindowIpc(
  getWin: () => BrowserWindow | null,
  trayController?: WindowTrayIpcController,
) {
  registerGuardedIpcOn('window:minimize', {
    handler: () => {
      getWin()?.minimize();
    },
  });

  registerGuardedIpcOn('window:maximize', {
    handler: () => {
      const win = getWin();
      if (!win) return;
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    },
  });

  registerGuardedIpcOn('window:close', {
    handler: () => {
      getWin()?.close();
    },
  });

  const domain = defineGuardedIpcDomain({
    domain: 'window',
    idempotent: false,
    syncPrecheck: true,
  });

  domain.handle('window:is-maximized', () => getWin()?.isMaximized() ?? false);
  domain.handle('window:is-full-screen', () => getWin()?.isFullScreen() ?? false);
  domain.handle('window:get-tray-state', (): WindowTrayState => {
    if (trayController) return trayController.getState();
    const prefs = readUserPreferencesFromDisk();
    return {
      supported: false,
      active: false,
      closeBehavior: prefs.closeBehavior ?? CLOSE_BEHAVIOR_DEFAULT,
      showTrayIcon: prefs.showTrayIcon ?? SHOW_TRAY_ICON_DEFAULT,
      hasActiveBackgroundWork: false,
    };
  });
  domain.handle(
    'window:resolve-close-request',
    (_event, rawInput: unknown): ResolveCloseRequestResult => {
      if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
        throw new Error('window: invalid-close-request-payload');
      }
      const input = rawInput as Record<string, unknown>;
      if (!isValidCloseRequestAction(input.action)) {
        throw new Error('window: invalid-close-request-action');
      }
      if (input.remember !== undefined && typeof input.remember !== 'boolean') {
        throw new Error('window: invalid-close-request-remember');
      }
      const normalized: ResolveCloseRequestInput = {
        action: input.action,
        ...(typeof input.remember === 'boolean' ? { remember: input.remember } : {}),
      };
      if (trayController) return trayController.resolveCloseRequest(normalized);
      if (normalized.action === 'quit') getWin()?.close();
      return { ok: true, action: normalized.action };
    },
  );

  // 09-29 UI 美化 W1-A（design §2.2）：窗口材质能力回传（只读）——盘上偏好 + 当前系统
  // 环境现算；renderer 以 effective 写 html[data-material]，不自行判断平台能力。
  domain.handle('window:get-material-state', () =>
    computeWindowMaterialState(readUserPreferencesFromDisk()),
  );
  // 系统「降低透明度」翻转 → 重新解析、施加到当前窗口、广播 window:material-changed。
  installReducedTransparencyWatcher(getWin, readUserPreferencesFromDisk);

  const logRejectedShellIpc = (channel: string) => (error: Error) => {
    try {
      getLogger().warn(
        { channel, err: error.message },
        'windowIpc: rejected untrusted one-way shell IPC',
      );
    } catch {
      // Best-effort audit logging only; fail-closed by returning without executing handler.
    }
  };

  registerGuardedIpcOn<[unknown]>('window:set-tray-activity', {
    onGuardRejected: logRejectedShellIpc('window:set-tray-activity'),
    handler: (_event, rawPayload: unknown) => {
      if (
        !trayController ||
        !rawPayload ||
        typeof rawPayload !== 'object' ||
        Array.isArray(rawPayload)
      )
        return;
      const payload = rawPayload as Record<string, unknown>;
      if (typeof payload.running !== 'boolean') return;
      trayController.setRendererActivity({
        running: payload.running,
        ...(typeof payload.summary === 'string' ? { summary: payload.summary } : {}),
      });
    },
  });

  // Reveal a file in the system file manager
  registerGuardedIpcOn<[string]>('shell:show-item-in-folder', {
    onGuardRejected: logRejectedShellIpc('shell:show-item-in-folder'),
    handler: (_event, fullPath: string) => {
      void handleShellShowItemInFolder(fullPath);
    },
  });

  // Open a directory in the system file manager.
  // Strictly requires a real non-symlink directory inside revealable scope + main-frame caller
  // so an attacker or malformed path can never invoke shell.openPath on an executable/script file (M-P0-02).
  registerGuardedIpcOn<[string]>('shell:open-path', {
    onGuardRejected: logRejectedShellIpc('shell:open-path'),
    handler: (_event, fullPath: string) => {
      void handleShellOpenPath(fullPath);
    },
  });

  // Open an external URL in the user's default browser. Restricted to https so
  // a renderer-supplied string can't trigger file://, javascript:, or other
  // schemes (potential local-resource access / abuse).
  registerGuardedIpcOn<[string]>('shell:open-external', {
    onGuardRejected: logRejectedShellIpc('shell:open-external'),
    handler: (_event, url: string) => {
      void handleShellOpenExternal(url);
    },
  });
}
