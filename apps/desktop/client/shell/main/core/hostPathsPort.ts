/**
 * Tier-0 Cross-Host Path & Utility-Process Port (`HostPathsPort`) — ZERO Electron imports.
 *
 * Replaces direct `electron.app.getPath(...)`, `app.getAppPath()`, `app.isPackaged`,
 * `process.resourcesPath`, and `utilityProcess.fork(...)` calls across Layers 1–5 so
 * desktop Electron (`apps/desktop/client/shell`) and BS Mode 2 headless Node servers
 * (`apps/server`) share one clean, testable abstraction.
 */

import os from 'node:os';
import path from 'node:path';

export type HostAppPathName =
  | 'home'
  | 'appData'
  | 'userData'
  | 'sessionData'
  | 'temp'
  | 'exe'
  | 'desktop'
  | 'documents'
  | 'downloads'
  | 'music'
  | 'pictures'
  | 'videos'
  | 'logs'
  | 'crashDumps';

export interface HostUtilityProcessHandle {
  readonly pid?: number;
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  once?(event: 'spawn', listener: () => void): unknown;
  readonly stdout?: NodeJS.ReadableStream | null;
  readonly stderr?: NodeJS.ReadableStream | null;
}

export interface HostUtilityProcessForkOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly execArgv?: readonly string[];
  readonly serviceName?: string;
  readonly stdio?: 'inherit' | 'pipe' | 'ignore' | readonly ('inherit' | 'pipe' | 'ignore')[];
}

export type HostUtilityProcessFactory = (
  modulePath: string,
  args?: readonly string[],
  options?: HostUtilityProcessForkOptions,
) => HostUtilityProcessHandle;

export interface HostPathsPort {
  getPath(name: HostAppPathName): string;
  getUserDataDir(): string;
  getAppPath(): string;
  getResourcesPath(): string;
  isPackaged(): boolean;
  getAppVersion?(): string;
  forkUtilityProcess?: HostUtilityProcessFactory;
}

export interface NodeFallbackHostPathsOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly tmpDir?: string;
  readonly appName?: string;
  readonly appPath?: string;
  readonly resourcesPath?: string;
  readonly userDataDir?: string;
  readonly isPackaged?: boolean;
  readonly appVersion?: string;
  readonly forkUtilityProcess?: HostUtilityProcessFactory;
}

const SYM = Symbol.for('closure.hostPathsPort');

/**
 * Pure Node.js fallback `HostPathsPort` for BS Mode 2 headless servers, CLI tools, and tests.
 * Uses OS-idiomatic XDG / AppData / Library directories with zero Electron dependencies.
 */
export function createNodeFallbackHostPathsPort(
  options: NodeFallbackHostPathsOptions = {},
): HostPathsPort {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  const tmp = options.tmpDir ?? os.tmpdir();
  const appName = options.appName ?? 'Closure';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const resolveAppDataDir = (): string => {
    if (platform === 'win32') {
      return env.APPDATA?.trim() || pathMod.join(home, 'AppData', 'Roaming');
    }
    if (platform === 'darwin') {
      return pathMod.join(home, 'Library', 'Application Support');
    }
    return env.XDG_CONFIG_HOME?.trim() || pathMod.join(home, '.config');
  };

  const appDataDir = resolveAppDataDir();
  const userDataDir = options.userDataDir ?? pathMod.join(appDataDir, appName);
  const appPath = options.appPath ?? process.cwd();
  const resourcesPath =
    options.resourcesPath ??
    ((process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || appPath);
  const packaged = options.isPackaged ?? false;

  const getPath = (name: HostAppPathName): string => {
    switch (name) {
      case 'home':
        return home;
      case 'appData':
        return appDataDir;
      case 'userData':
        return userDataDir;
      case 'sessionData':
        return userDataDir;
      case 'temp':
        return tmp;
      case 'exe':
        return process.execPath;
      case 'desktop':
        return pathMod.join(home, 'Desktop');
      case 'documents':
        return pathMod.join(home, 'Documents');
      case 'downloads':
        return pathMod.join(home, 'Downloads');
      case 'music':
        return pathMod.join(home, 'Music');
      case 'pictures':
        return pathMod.join(home, 'Pictures');
      case 'videos':
        return pathMod.join(home, 'Videos');
      case 'logs':
        return pathMod.join(userDataDir, 'logs');
      case 'crashDumps':
        return pathMod.join(userDataDir, 'Crashpad');
    }
  };

  return {
    getPath,
    getUserDataDir: () => userDataDir,
    getAppPath: () => appPath,
    getResourcesPath: () => resourcesPath,
    isPackaged: () => packaged,
    ...(options.appVersion !== undefined ? { getAppVersion: () => options.appVersion! } : {}),
    ...(options.forkUtilityProcess ? { forkUtilityProcess: options.forkUtilityProcess } : {}),
  };
}

export function registerHostPathsPort(port: HostPathsPort): HostPathsPort {
  (globalThis as Record<symbol, unknown>)[SYM] = port;
  return port;
}

export function getHostPathsPort(): HostPathsPort | undefined {
  return (globalThis as Record<symbol, unknown>)[SYM] as HostPathsPort | undefined;
}

/** Returns registered `HostPathsPort`, or lazily provides a pure Node.js fallback if unregistered. */
export function resolveHostPathsPort(): HostPathsPort {
  return getHostPathsPort() ?? createNodeFallbackHostPathsPort();
}

/** Fail-Closed lookup requiring an explicitly registered `HostPathsPort`. */
export function requireHostPathsPort(): HostPathsPort {
  const port = getHostPathsPort();
  if (!port) {
    throw new Error('core-port-unregistered:hostPathsPort');
  }
  return port;
}

export function resetHostPathsPortForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
