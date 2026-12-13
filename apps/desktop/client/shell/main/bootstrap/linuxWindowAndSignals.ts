import { app, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const POSIX_SIGNAL_NUMBERS = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGTERM: 15,
} as const;

export type PosixShutdownSignal = keyof typeof POSIX_SIGNAL_NUMBERS;

export interface PosixSignalHandlerDeps {
  platform?: NodeJS.Platform;
  processLike?: Pick<NodeJS.Process, 'on' | 'off'>;
  graceBudgetMs?: number;
  hardFallbackMs?: number;
  hardFallbackExtraMs?: number;
  forceCleanupCapMs?: number;
  logger?: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    warn: (obj: Record<string, unknown>, msg: string) => void;
  };
  requestAppQuit: () => void;
  forceKillProcesses: () => Promise<void> | void;
  closeAllDbs: () => void;
  exitApp: (code: number) => void;
}

/**
 * Align Linux X11 WM_CLASS / Wayland app_id with `StartupWMClass: Closure` without calling
 * `app.setName()` (which could alter existing `app.getPath('userData')` in dev/packaged runs).
 */
export function applyLinuxStartupWmClass(platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'linux') return;
  try {
    app.commandLine?.appendSwitch?.('class', 'Closure');
  } catch {
    // Best-effort for test mocks without commandLine.
  }
}

/**
 * Resolve runtime window/taskbar icon path. On Linux prefer high-res `build/icons/{256,512}x*.png`
 * before falling back to `resources/icon.png`; on Windows prefer `resources/icon.ico`.
 */
export function resolveAppIcon(deps?: {
  platform?: NodeJS.Platform;
  baseDir?: string;
  fileExists?: (filePath: string) => boolean;
}): string {
  const platform = deps?.platform ?? process.platform;
  const rootDir = deps?.baseDir ?? path.join(__dirname, '../..');
  const resourcesBase = path.join(rootDir, 'resources');
  if (platform === 'win32') {
    return path.join(resourcesBase, 'icon.ico');
  }
  if (platform === 'linux') {
    const checkExists = deps?.fileExists ?? existsSync;
    const candidates = [
      path.join(rootDir, 'build', 'icons', '256x256.png'),
      path.join(rootDir, 'build', 'icons', '512x512.png'),
    ];
    for (const candidate of candidates) {
      try {
        if (checkExists(candidate)) return candidate;
      } catch {
        // Ignore stat/fs errors and continue to fallback.
      }
    }
  }
  return path.join(resourcesBase, 'icon.png');
}

/**
 * Resolve the user Documents directory safely across platforms.
 * On minimal Linux desktops without xdg-user-dirs, `app.getPath('documents')` may throw
 * or return `os.homedir()` directly; fall back to `path.join(homedir, 'Documents')`.
 */
export function resolveSafeDocumentsDir(deps?: {
  getDocumentsPath?: () => string;
  homedir?: () => string;
  platform?: NodeJS.Platform;
}): string {
  const home = (deps?.homedir ?? os.homedir)();
  const platform = deps?.platform ?? process.platform;
  const fallback = path.join(home, 'Documents');
  try {
    const docs = (deps?.getDocumentsPath ?? (() => app.getPath('documents')))();
    if (typeof docs !== 'string' || docs.trim().length === 0) {
      return fallback;
    }
    const resolvedDocs = path.resolve(docs);
    const resolvedHome = path.resolve(home);
    const sameAsHome =
      platform === 'win32'
        ? resolvedDocs.toLowerCase() === resolvedHome.toLowerCase()
        : resolvedDocs === resolvedHome;
    return sameAsHome ? fallback : docs;
  } catch {
    return fallback;
  }
}

/**
 * Broadcast maximize/fullscreen transitions so custom titlebars (especially on Linux WMs)
 * stay in sync with OS-driven window state changes.
 */
export function attachMaximizedStateBroadcast(
  win: Pick<BrowserWindow, 'on' | 'isDestroyed' | 'isMaximized' | 'isFullScreen' | 'webContents'>,
): void {
  const broadcast = () => {
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
    const isMax =
      (typeof win.isMaximized === 'function' && win.isMaximized()) ||
      (typeof win.isFullScreen === 'function' && win.isFullScreen());
    if (
      win.webContents &&
      (typeof win.webContents.isDestroyed !== 'function' || !win.webContents.isDestroyed())
    ) {
      win.webContents.send('window:maximized-changed', isMax);
    }
  };
  win.on('maximize', broadcast);
  win.on('unmaximize', broadcast);
  win.on('enter-full-screen', broadcast);
  win.on('leave-full-screen', broadcast);
}

/**
 * Install POSIX signal handlers (`SIGINT`, `SIGTERM`, `SIGHUP`) driving graceful shutdown
 * via `MainShutdownCoordinator` (`app.quit()`), with re-entrancy guard and hard fallback
 * (default `>= 16s` covering close-confirm + 4-phase shutdown, or second signal -> force cleanup + closeAllDbs + exit(128 + sigNum)).
 */
export function installPosixSignalHandlers(deps: PosixSignalHandlerDeps): () => void {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') return () => {};

  const proc = deps.processLike ?? process;
  if (typeof proc?.on !== 'function') return () => {};

  const graceBudgetMs = deps.graceBudgetMs ?? 6_000;
  const hardFallbackMs =
    deps.hardFallbackMs !== undefined
      ? deps.hardFallbackMs
      : deps.hardFallbackExtraMs !== undefined
        ? graceBudgetMs + deps.hardFallbackExtraMs
        : Math.max(graceBudgetMs + 10_000, 16_000);
  const forceCleanupCapMs = deps.forceCleanupCapMs ?? 1_000;

  let shuttingDown = false;
  let forceExitStarted = false;
  let hardFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let forceCapTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (hardFallbackTimer !== null) {
      clearTimeout(hardFallbackTimer);
      hardFallbackTimer = null;
    }
    if (forceCapTimer !== null) {
      clearTimeout(forceCapTimer);
      forceCapTimer = null;
    }
  };

  const triggerForceExit = (
    signal: PosixShutdownSignal,
    reason: 'second-signal' | 'grace-timeout' | 'quit-error',
  ) => {
    if (forceExitStarted) return;
    forceExitStarted = true;
    clearTimers();
    const exitCode = 128 + POSIX_SIGNAL_NUMBERS[signal];
    try {
      deps.logger?.warn(
        { signal, reason, exitCode },
        'POSIX shutdown escalating to forced cleanup and exit',
      );
    } catch {
      // Ignore logger failures during signal teardown.
    }

    let exited = false;
    const finalizeExit = () => {
      if (exited) return;
      exited = true;
      if (forceCapTimer !== null) {
        clearTimeout(forceCapTimer);
        forceCapTimer = null;
      }
      try {
        deps.closeAllDbs();
      } catch {
        // Best-effort DB close before hard exit.
      }
      deps.exitApp(exitCode);
    };

    forceCapTimer = setTimeout(finalizeExit, forceCleanupCapMs);
    (forceCapTimer as { unref?: () => void }).unref?.();

    void Promise.resolve()
      .then(() => deps.forceKillProcesses())
      .catch(() => {})
      .finally(finalizeExit);
  };

  const listeners = new Map<PosixShutdownSignal, () => void>();
  for (const signal of Object.keys(POSIX_SIGNAL_NUMBERS) as PosixShutdownSignal[]) {
    const handler = () => {
      if (shuttingDown) {
        triggerForceExit(signal, 'second-signal');
        return;
      }
      shuttingDown = true;
      try {
        deps.logger?.info(
          { signal, hardFallbackMs },
          'received POSIX shutdown signal; initiating graceful shutdown',
        );
      } catch {
        // Ignore logger failures during signal teardown.
      }
      hardFallbackTimer = setTimeout(() => {
        triggerForceExit(signal, 'grace-timeout');
      }, hardFallbackMs);
      (hardFallbackTimer as { unref?: () => void }).unref?.();
      try {
        deps.requestAppQuit();
      } catch {
        triggerForceExit(signal, 'quit-error');
      }
    };
    listeners.set(signal, handler);
    proc.on(signal, handler);
  }

  return () => {
    clearTimers();
    for (const [signal, handler] of listeners) {
      if (typeof proc.off === 'function') {
        proc.off(signal, handler);
      }
    }
    listeners.clear();
  };
}
