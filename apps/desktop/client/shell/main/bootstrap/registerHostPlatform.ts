/**
 * Electron desktop-shell composition root for `HostPlatformAdapter` and the 4 zero-Electron
 * cross-host core ports (`HostPathsPort`, `NotifyUiPort`, `MediaHostPort`, `FrameGuardPort`).
 *
 * Called once early inside `app.whenReady()` (and exported via `wireCorePorts.ts` so
 * `main/index.ts` adds 0 new eager top-level imports under Rule 19).
 */

import * as electron from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { getAppVersion } from '../appVersion';
import { registerFrameGuardPort } from '../core/frameGuardPort';
import {
  createNodeFallbackHostPathsPort,
  registerHostPathsPort,
  type HostAppPathName,
  type HostUtilityProcessFactory,
} from '../core/hostPathsPort';
import { registerMediaHostPort } from '../core/mediaHostPort';
import { registerNotifyUiPort } from '../core/notifyUiPort';
import { requireCurrentMainFrame } from '../ipc/nativeMainFrame';
import { renderPdfViaHiddenElectronWindow } from '../platform/electronPdfRenderer';
import { createElectronHostPlatformAdapter } from '../platform/electronUiBindings';

let registered = false;

const safeOpt = <V>(fn: () => V | undefined): V | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

function createElectronHostPathsPort() {
  const app = safeOpt(() => electron.app);
  const utilityProcess = safeOpt(() => electron.utilityProcess);
  const fallback = createNodeFallbackHostPathsPort({
    appName: 'Closure',
    appPath: typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd(),
    isPackaged: Boolean(app?.isPackaged),
  });
  const forkUtilityProcess: HostUtilityProcessFactory | undefined =
    typeof utilityProcess?.fork === 'function'
      ? (modulePath, args, options) =>
          utilityProcess.fork(
            modulePath,
            args ? [...args] : undefined,
            options
              ? {
                  ...(options.cwd ? { cwd: options.cwd } : {}),
                  ...(options.env ? { env: options.env } : {}),
                  ...(options.execArgv ? { execArgv: [...options.execArgv] } : {}),
                  ...(options.serviceName ? { serviceName: options.serviceName } : {}),
                  ...(options.stdio
                    ? { stdio: options.stdio as 'inherit' | 'pipe' | 'ignore' }
                    : {}),
                }
              : undefined,
          )
      : undefined;

  return {
    getPath(name: HostAppPathName): string {
      try {
        return app ? app.getPath(name) : fallback.getPath(name);
      } catch {
        return fallback.getPath(name);
      }
    },
    getUserDataDir(): string {
      try {
        return app ? app.getPath('userData') : fallback.getUserDataDir();
      } catch {
        return fallback.getUserDataDir();
      }
    },
    getAppPath(): string {
      try {
        return app ? app.getAppPath() : fallback.getAppPath();
      } catch {
        return fallback.getAppPath();
      }
    },
    getResourcesPath(): string {
      const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
      return typeof resourcesPath === 'string' && resourcesPath.length > 0
        ? resourcesPath
        : fallback.getResourcesPath();
    },
    isPackaged: () => Boolean(app?.isPackaged),
    getAppVersion: () => getAppVersion(),
    ...(forkUtilityProcess ? { forkUtilityProcess } : {}),
  };
}

function createElectronNotifyUiPort() {
  return {
    broadcast(channel: string, payload: unknown) {
      let sent = 0;
      let failed = 0;
      const BrowserWindow = safeOpt(() => electron.BrowserWindow);
      if (typeof BrowserWindow?.getAllWindows !== 'function') {
        return { sent, failed };
      }
      for (const win of BrowserWindow.getAllWindows()) {
        try {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send(channel, payload);
            sent += 1;
          }
        } catch {
          failed += 1;
        }
      }
      return { sent, failed };
    },
  };
}

function createElectronMediaHostPort() {
  return {
    systemFetch: (url: string, init?: RequestInit): Promise<Response> => {
      const net = safeOpt(() => electron.net);
      return typeof net?.fetch === 'function' ? net.fetch(url, init) : globalThis.fetch(url, init);
    },
    resolveSessionProxy: async (targetUrl: string): Promise<string | undefined> =>
      safeOpt(() => electron.session)
        ?.defaultSession?.resolveProxy?.(targetUrl)
        .catch(() => undefined),
    renderPdfPagesToImages: (pdfBytes: Buffer, maxPages: number, signal?: AbortSignal) =>
      renderPdfViaHiddenElectronWindow(pdfBytes, maxPages, signal),
    decodeAndResizeImage: async (req: {
      readonly bytes: Buffer | Uint8Array;
      readonly width?: number;
      readonly height?: number;
      readonly quality?: 'good' | 'better' | 'best';
    }) => {
      const nativeImage = safeOpt(() => electron.nativeImage);
      if (typeof nativeImage?.createFromBuffer !== 'function') {
        return { supported: false as const, reason: 'native-image-unavailable' };
      }
      try {
        const input = Buffer.isBuffer(req.bytes) ? req.bytes : Buffer.from(req.bytes);
        let img = nativeImage.createFromBuffer(input);
        if (img.isEmpty()) {
          return { supported: false as const, reason: 'native-image-empty' };
        }
        if (req.width !== undefined || req.height !== undefined) {
          img = img.resize({
            ...(req.width !== undefined ? { width: req.width } : {}),
            ...(req.height !== undefined ? { height: req.height } : {}),
            ...(req.quality ? { quality: req.quality } : {}),
          });
        }
        const size = img.getSize();
        return {
          supported: true as const,
          pngBytes: img.toPNG(),
          width: size.width,
          height: size.height,
        };
      } catch {
        return { supported: false as const, reason: 'native-image-decode-failed' };
      }
    },
  };
}

function createElectronFrameGuardPort() {
  return {
    assertTrustedRequestContext(context: unknown): void {
      requireCurrentMainFrame(context as IpcMainInvokeEvent | undefined);
    },
    isTrustedRequestContext(context: unknown): boolean {
      try {
        requireCurrentMainFrame(context as IpcMainInvokeEvent | undefined);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * Idempotently registers `HostPlatformAdapter` (Electron desktop bindings) and all 4
 * zero-Electron cross-host core ports (`HostPathsPort`, `NotifyUiPort`, `MediaHostPort`,
 * `FrameGuardPort`).
 */
export function registerElectronHostPorts(): void {
  if (registered) return;
  registered = true;
  createElectronHostPlatformAdapter({ registerAsSingleton: true });
  registerHostPathsPort(createElectronHostPathsPort());
  registerNotifyUiPort(createElectronNotifyUiPort());
  registerMediaHostPort(createElectronMediaHostPort());
  registerFrameGuardPort(createElectronFrameGuardPort());
}

/** Test-only reset seam allowing repeated registration across isolated suites. */
export function resetElectronHostPortsRegistrationForTest(): void {
  registered = false;
}
