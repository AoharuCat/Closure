/** Electron desktop-shell UI bindings for `HostPlatformAdapter` (Layer 6 ONLY). */

import * as electron from 'electron';
import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  hasDangerousMacosBundleSegment,
  normalizeBooleanPreference,
  TRANSPARENCY_EFFECTS_DEFAULT,
  type PowerMonitorEventType,
  type UserPreferencesConfig,
} from '@closure/shared-contracts';
import {
  buildWindowMaterialState,
  OPAQUE_WINDOW_BACKGROUND,
  parseWindowsBuild,
  resolveOpaqueWindowBackground,
  resolveWindowMaterial,
  TRANSPARENT_WINDOW_BACKGROUND,
  type MaterialEnv,
} from '@closure/shell-core/windowMaterial';
import {
  createHostPlatformAdapter,
  registerHostPlatformAdapter,
  type CreateHostPlatformAdapterOptions,
} from '@closure/shell-core/platform/adapter';
import { evaluateKeyEncryptionDiagnostics } from '@closure/shell-core/platform/adapter/sharedCredentials';
import {
  buildExternalOpenCommandForPlatform,
  validateSafeExternalUrl,
} from '@closure/shell-core/platform/adapter/sharedProxy';
import type * as T from '@closure/shell-core/platform/adapter/types';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const POWER_EVENTS: readonly PowerMonitorEventType[] = [
  'suspend',
  'resume',
  'lock-screen',
  'unlock-screen',
  'shutdown',
];
const winMap = new WeakMap<T.HostWindowHandle, electron.BrowserWindow>();

export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
  encryptStringAsync?: (plainText: string) => Promise<Buffer>;
  decryptStringAsync?: (
    encrypted: Buffer,
  ) => Promise<string | { readonly result: string; readonly shouldReEncrypt?: boolean }>;
}

export interface ElectronUiBindingsDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly appApi?: typeof electron.app;
  readonly shellApi?: typeof electron.shell;
  readonly dialogApi?: typeof electron.dialog;
  readonly safeStorageApi?: ElectronSafeStorageLike;
  readonly powerMonitorApi?: Pick<typeof electron.powerMonitor, 'on' | 'removeListener'>;
  readonly nativeThemeApi?: Pick<
    typeof electron.nativeTheme,
    'prefersReducedTransparency' | 'shouldUseDarkColors'
  >;
  readonly notificationCtor?: {
    isSupported?: () => boolean;
    new (opts: { title: string; body: string; silent?: boolean }): { show(): void };
  };
  readonly resolveSessionProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly fileExistsSync?: (filePath: string) => boolean;
  readonly osReleaseFn?: () => string;
}

const safeOpt = <V>(fn: () => V | undefined): V | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};
const errStr = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const safeBool = (fn: () => boolean): boolean => {
  try {
    return fn();
  } catch {
    return false;
  }
};

/** Wraps an Electron `BrowserWindow` into the opaque zero-Electron `HostWindowHandle`. */
export function wrapBrowserWindowAsHostHandle(win: electron.BrowserWindow): T.HostWindowHandle {
  const live = (fn: () => void) => {
    if (!win.isDestroyed()) fn();
  };
  const handle: T.HostWindowHandle = {
    id: String(win.id),
    isDestroyed: () => win.isDestroyed(),
    isMaximized: () => !win.isDestroyed() && win.isMaximized(),
    isFullScreen: () => !win.isDestroyed() && win.isFullScreen(),
    isMinimized: () => !win.isDestroyed() && win.isMinimized(),
    show: () => live(() => win.show()),
    hide: () => live(() => win.hide()),
    focus: () => live(() => win.focus()),
    restore: () => live(() => win.restore()),
    close: () => live(() => win.close()),
    sendToRenderer: (ch, ...args) => {
      const wc = win.webContents;
      if (
        !win.isDestroyed() &&
        wc &&
        !wc.isDestroyed() &&
        wc.mainFrame &&
        !wc.mainFrame.isDestroyed?.()
      ) {
        wc.send(ch, ...args);
      }
    },
    setBackgroundColor: (c) => live(() => win.setBackgroundColor?.(c)),
    setBackgroundMaterial: (m) => live(() => win.setBackgroundMaterial?.(m)),
    setVibrancy: (v) => live(() => win.setVibrancy?.(v)),
    setProgressBar: (p) => live(() => win.setProgressBar?.(p)),
  };
  winMap.set(handle, win);
  return handle;
}

export function unwrapHostWindowHandle(h: T.HostWindowHandle | null | undefined) {
  const win = h ? winMap.get(h) : undefined;
  return win && !win.isDestroyed() ? win : undefined;
}

export function createElectronSecretStorageBackend(
  api: ElectronSafeStorageLike | undefined = safeOpt(
    () => electron.safeStorage as ElectronSafeStorageLike | undefined,
  ),
): T.SecretStorageBackendPort | undefined {
  if (!api || typeof api.isEncryptionAvailable !== 'function') return undefined;
  return {
    isEncryptionAvailable: () => api.isEncryptionAvailable(),
    encryptString: (t) => api.encryptString(t),
    decryptString: (b) => api.decryptString(b),
    ...(typeof api.getSelectedStorageBackend === 'function'
      ? { getSelectedStorageBackend: () => api.getSelectedStorageBackend!() }
      : {}),
    encryptStringAsync: async (t) =>
      typeof api.encryptStringAsync === 'function'
        ? api.encryptStringAsync(t)
        : api.encryptString(t),
    decryptStringAsync: async (b) => {
      if (typeof api.decryptStringAsync !== 'function') return api.decryptString(b);
      const out = await api.decryptStringAsync(b);
      return typeof out === 'string' ? out : out.result;
    },
  };
}

function createDesktopOpenPort(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  shellApi: typeof electron.shell,
): T.HostDesktopOpenPort {
  const hint = (action: string) =>
    platform === 'linux'
      ? `Linux ${action} failed; ensure xdg-open and a desktop session are available.`
      : undefined;

  const openRegularDir = async (
    dir: string,
    notDirErr: string,
    action: string,
  ): Promise<T.DesktopOpenResult> => {
    try {
      if (hasDangerousMacosBundleSegment(dir))
        return { ok: false, error: 'dangerous-macos-bundle' };
      const st = await lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, error: notDirErr };
      const real = await realpath(dir);
      if (hasDangerousMacosBundleSegment(real))
        return { ok: false, error: 'dangerous-macos-bundle' };
      const err = await shellApi.openPath(real);
      return err ? { ok: false, error: err, hint: hint('openPath') } : { ok: true };
    } catch (err) {
      return { ok: false, error: errStr(err), hint: hint(action) };
    }
  };

  return {
    async revealInFileManager(absPath) {
      if (!absPath || !path.isAbsolute(absPath)) return { ok: false, error: 'path-not-absolute' };
      if (!(await lstat(absPath).catch(() => null))) return { ok: false, error: 'path-not-found' };
      const fallback = () =>
        openRegularDir(path.dirname(absPath), 'parent-not-regular-directory', 'parent fallback');
      if (platform === 'linux' && !env.DBUS_SESSION_BUS_ADDRESS?.trim()) return fallback();
      try {
        shellApi.showItemInFolder(absPath);
        return { ok: true };
      } catch (err) {
        return platform === 'linux' ? fallback() : { ok: false, error: errStr(err) };
      }
    },
    async openDirectoryPath(absPath) {
      if (!absPath || !path.isAbsolute(absPath)) return { ok: false, error: 'path-not-absolute' };
      return openRegularDir(absPath, 'not-regular-directory', 'openPath');
    },
    async openExternalUrl(url, opts) {
      let safeUrl: string;
      try {
        safeUrl = validateSafeExternalUrl(url);
      } catch (err) {
        return { ok: false, error: errStr(err) };
      }
      const effEnv = opts?.env ?? env;
      if (platform === 'linux' && !effEnv.DISPLAY?.trim() && !effEnv.WAYLAND_DISPLAY?.trim()) {
        return {
          ok: false,
          error: `[EXTERNAL_OPEN_LINUX_HEADLESS] No graphical session; open manually: ${safeUrl}`,
          hint: hint('openExternal'),
        };
      }
      try {
        await shellApi.openExternal(safeUrl);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: errStr(err), hint: hint('openExternal') };
      }
    },
    buildExternalOpenCommand: (safeUrl) => buildExternalOpenCommandForPlatform(safeUrl, platform),
  };
}

function createAppIntegrationPort(
  platform: NodeJS.Platform,
  appApi: typeof electron.app,
  pmApi: Pick<typeof electron.powerMonitor, 'on' | 'removeListener'> | undefined,
  NotificationCtor: ElectronUiBindingsDeps['notificationCtor'],
): T.HostAppIntegrationPort {
  const dock = (
    appApi as unknown as {
      dock?: {
        setBadge?: (t: string) => void;
        bounce?: (t?: 'critical' | 'informational') => number;
      };
    }
  )?.dock;

  return {
    getAutoLaunchEnabled: () =>
      safeBool(() => Boolean(appApi.getLoginItemSettings?.().openAtLogin)),
    setAutoLaunchEnabled: (openAtLogin) =>
      safeBool(() => (appApi.setLoginItemSettings?.({ openAtLogin }), true)),
    registerProtocolHandler: (scheme) =>
      /^[a-z][a-z0-9+.-]*$/i.test(scheme) &&
      safeBool(() => Boolean(appApi.setAsDefaultProtocolClient?.(scheme))),
    setDockBadge: (text) =>
      platform === 'darwin' &&
      typeof dock?.setBadge === 'function' &&
      safeBool(
        () => (
          dock.setBadge!(
            String(text ?? '')
              .replace(CONTROL_CHAR_RE, '')
              .trim()
              .slice(0, 16),
          ),
          true
        ),
      ),
    bounceDock: (type = 'informational') => {
      if (platform === 'darwin') safeBool(() => (dock?.bounce?.(type), true));
    },
    showNotification: (payload) => {
      const title = payload.title.trim();
      if (!title || !NotificationCtor) return false;
      return safeBool(() => {
        if (NotificationCtor.isSupported && !NotificationCtor.isSupported()) return false;
        new NotificationCtor({
          title: title.slice(0, 120),
          body: payload.body.trim().slice(0, 512),
          ...(payload.silent !== undefined ? { silent: payload.silent } : {}),
        }).show();
        return true;
      });
    },
    attachPowerMonitor: (onEvent) => {
      if (!pmApi || typeof pmApi.on !== 'function') return () => {};
      const bound = POWER_EVENTS.map((ev) => {
        const fn = () => onEvent(ev);
        pmApi.on(ev as Parameters<typeof electron.powerMonitor.on>[0], fn);
        return { ev, fn };
      });
      let detached = false;
      return () => {
        if (detached) return;
        detached = true;
        for (const { ev, fn } of bound) {
          try {
            pmApi.removeListener?.(
              ev as Parameters<typeof electron.powerMonitor.removeListener>[0],
              fn,
            );
          } catch {}
        }
      };
    },
  };
}

function createWindowChromePort(
  platform: NodeJS.Platform,
  dialogApi: typeof electron.dialog,
  themeApi: ElectronUiBindingsDeps['nativeThemeApi'],
  existsFn: (p: string) => boolean,
  osReleaseFn: () => string,
): T.HostWindowChromePort {
  const matEnv = (prefs: Partial<UserPreferencesConfig>): MaterialEnv => ({
    platform,
    osBuild: platform === 'win32' ? parseWindowsBuild(osReleaseFn()) : null,
    reducedTransparency:
      (platform === 'win32' || platform === 'darwin') &&
      Boolean(themeApi?.prefersReducedTransparency),
    transparencyEffects: normalizeBooleanPreference(
      prefs.transparencyEffects,
      TRANSPARENCY_EFFECTS_DEFAULT,
    ),
    hasWallpaper: Boolean(prefs.wallpaperUrl?.trim()),
  });
  const commonDialog = (opts: T.HostOpenDialogOptions | T.HostSaveDialogOptions) => ({
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.defaultPath ? { defaultPath: opts.defaultPath } : {}),
    ...(opts.buttonLabel ? { buttonLabel: opts.buttonLabel } : {}),
    ...(opts.filters
      ? { filters: opts.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })) }
      : {}),
  });
  const pickIcon = (root: string, rels: readonly string[], fb: number) => {
    const abs = rels.map((rel) => path.join(root, rel));
    return abs.find(existsFn) ?? abs[fb]!;
  };

  return {
    resolveChromeOptions: () =>
      platform === 'darwin'
        ? { frame: true, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 13 } }
        : { frame: false },
    resolveMaterialState: (prefs) => buildWindowMaterialState(prefs.windowMaterial, matEnv(prefs)),
    applyMaterialToWindow: (win, prefs) => {
      if (win.isDestroyed()) return null;
      const env = matEnv(prefs);
      const res = resolveWindowMaterial(prefs.windowMaterial, env);
      const state = buildWindowMaterialState(prefs.windowMaterial, env);
      if (res.kind === 'native-win') {
        win.setBackgroundColor?.(TRANSPARENT_WINDOW_BACKGROUND);
        win.setBackgroundMaterial?.(res.value);
      } else if (res.kind === 'native-mac') {
        win.setVibrancy?.(res.vibrancy);
        win.setBackgroundColor?.(TRANSPARENT_WINDOW_BACKGROUND);
      } else {
        win.setBackgroundMaterial?.('none');
        win.setVibrancy?.(null);
        const bg = resolveOpaqueWindowBackground({
          theme: prefs.theme,
          customTheme: prefs.customTheme,
          systemShouldUseDarkColors: Boolean(themeApi?.shouldUseDarkColors),
        });
        win.setBackgroundColor?.(bg || OPAQUE_WINDOW_BACKGROUND);
      }
      return state;
    },
    resolveAppIcon: (root) =>
      pickIcon(
        root,
        platform === 'win32'
          ? ['resources/icon.ico', 'resources/icon.png']
          : ['resources/icon.png', 'build/icons/256x256.png'],
        0,
      ),
    resolveTrayIconPath: (root) =>
      pickIcon(
        root,
        platform === 'win32'
          ? ['resources/icon.ico', 'resources/icon.png']
          : ['build/icons/32x32.png', 'resources/icon.png', 'build/icons/256x256.png'],
        platform === 'win32' ? 1 : 2,
      ),
    async showOpenDialog(win, opts) {
      const owner = unwrapHostWindowHandle(win);
      const dOpts: electron.OpenDialogOptions = {
        ...commonDialog(opts),
        ...(opts.properties ? { properties: [...opts.properties] } : {}),
      };
      const res = owner
        ? await dialogApi.showOpenDialog(owner, dOpts)
        : await dialogApi.showOpenDialog(dOpts);
      return res.canceled || res.filePaths.length === 0 ? null : res.filePaths;
    },
    async showSaveDialog(win, opts) {
      const owner = unwrapHostWindowHandle(win);
      const dOpts: electron.SaveDialogOptions = commonDialog(opts);
      const res = owner
        ? await dialogApi.showSaveDialog(owner, dOpts)
        : await dialogApi.showSaveDialog(dOpts);
      return res.canceled || !res.filePath ? null : res.filePath;
    },
  };
}

/** Enriches an OS `HostPlatformAdapter` with Electron desktop UI ports & `safeStorage`. */
export function attachElectronUiBindings(
  baseAdapter: T.HostPlatformAdapter,
  deps: ElectronUiBindingsDeps = {},
): T.HostPlatformAdapter {
  const platform = deps.platform ?? baseAdapter.platform;
  const env = deps.env ?? process.env;
  // sync-fs-allow: synchronous icon existence probe required by resolveAppIcon / resolveTrayIconPath
  const existsFn = deps.fileExistsSync ?? existsSync;
  const secretBackend =
    createElectronSecretStorageBackend(deps.safeStorageApi) ??
    baseAdapter.credentials.getSecretStorageBackend();
  const resolveSessionProxy =
    deps.resolveSessionProxy ??
    (async (url: string) =>
      safeOpt(() => electron.session)
        ?.defaultSession?.resolveProxy?.(url)
        .catch(() => undefined));

  return {
    ...baseAdapter,
    hostMode: 'desktop-electron',
    shellEnv: {
      ...baseAdapter.shellEnv,
      resolveSystemProxy: (url, opts) =>
        baseAdapter.shellEnv.resolveSystemProxy(url, { resolveSessionProxy, ...opts }),
    },
    credentials: {
      ...baseAdapter.credentials,
      probeKeyEncryptionDiagnostics: (opts) =>
        evaluateKeyEncryptionDiagnostics({
          platform,
          defaultBackend: secretBackend,
          options: { env, ...opts },
        }),
      getSecretStorageBackend: () => secretBackend,
    },
    desktopOpen: createDesktopOpenPort(
      platform,
      env,
      deps.shellApi ?? safeOpt(() => electron.shell) ?? ({} as typeof electron.shell),
    ),
    appIntegration: createAppIntegrationPort(
      platform,
      deps.appApi ?? safeOpt(() => electron.app) ?? ({} as typeof electron.app),
      deps.powerMonitorApi ?? safeOpt(() => electron.powerMonitor),
      deps.notificationCtor ??
        (safeOpt(
          () => electron.Notification,
        ) as unknown as ElectronUiBindingsDeps['notificationCtor']),
    ),
    windowChrome: createWindowChromePort(
      platform,
      deps.dialogApi ?? safeOpt(() => electron.dialog) ?? ({} as typeof electron.dialog),
      deps.nativeThemeApi ?? safeOpt(() => electron.nativeTheme),
      existsFn,
      deps.osReleaseFn ?? (() => os.release()),
    ),
  };
}

export function createElectronHostPlatformAdapter(
  options: CreateHostPlatformAdapterOptions & {
    readonly electronBindings?: ElectronUiBindingsDeps;
    readonly registerAsSingleton?: boolean;
  } = {},
): T.HostPlatformAdapter {
  const bound = attachElectronUiBindings(
    createHostPlatformAdapter({ ...options, hostMode: 'desktop-electron' }),
    options.electronBindings,
  );
  if (options.registerAsSingleton) registerHostPlatformAdapter(bound);
  return bound;
}
