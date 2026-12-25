import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const { onMock, handleMock, warnMock, openExternalMock, openPathMock, showItemInFolderMock } =
  vi.hoisted(() => ({
    onMock: vi.fn(),
    handleMock: vi.fn(),
    warnMock: vi.fn(),
    openExternalMock: vi.fn(),
    openPathMock: vi.fn(),
    showItemInFolderMock: vi.fn(),
  }));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => os.tmpdir() },
  BrowserWindow: { fromWebContents: () => null },
  nativeTheme: { prefersReducedTransparency: false, themeSource: 'system', on: vi.fn() },
  ipcMain: { on: onMock, handle: handleMock, removeHandler: vi.fn(), removeListener: vi.fn() },
  shell: {
    openExternal: openExternalMock,
    openPath: openPathMock,
    showItemInFolder: showItemInFolderMock,
  },
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: warnMock, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  handleShellOpenExternal,
  handleShellOpenPath,
  handleShellShowItemInFolder,
  registerWindowIpc,
} from '../main/ipc/windowIpc';
import {
  POSIX_SIGNAL_NUMBERS,
  installPosixSignalHandlers,
  resolveAppIcon,
  resolveSafeDocumentsDir,
} from '../main/bootstrap/linuxWindowAndSignals';

function makeMainEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 42, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

describe('windowIpc shell:* Linux xdg-open & fallback hardening', () => {
  let tmpDir: string;
  let onHandlers: Map<string, (...args: unknown[]) => unknown>;
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const origDbusAddress = process.env.DBUS_SESSION_BUS_ADDRESS;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-window-ipc-'));
    allowPath(tmpDir);
    registerWindowIpc(() => null);
    onHandlers = new Map(
      onMock.mock.calls.map(([ch, fn]) => [String(ch), fn as (...args: unknown[]) => unknown]),
    );
  });

  afterEach(() => {
    revokePath(tmpDir);
    rmBestEffort(tmpDir);
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    if (origDbusAddress === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = origDbusAddress;
  });

  it('shell:open-external catches rejected openExternal with Linux xdg-open warning and zero unhandled rejection', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    openExternalMock.mockRejectedValueOnce(new Error('xdg-open exited with code 1'));

    const listener = onHandlers.get('shell:open-external')!;
    listener(makeMainEvent(), 'https://example.com/docs');

    await vi.waitFor(() => {
      expect(warnMock).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'shell:open-external',
          platform: 'linux',
          hint: expect.stringContaining('xdg-open'),
        }),
        expect.stringContaining('shell.openExternal failed'),
      );
    });
    expect(openExternalMock).toHaveBeenCalledExactlyOnceWith('https://example.com/docs');

    openExternalMock.mockRejectedValueOnce(new Error('xdg-open missing'));
    await expect(handleShellOpenExternal('https://example.com/docs')).resolves.toBeUndefined();
  });

  it('shell:open-path awaits shell.openPath and logs structured warning when non-empty error string is returned', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const dir = path.join(tmpDir, 'open-me');
    mkdirSync(dir, { recursive: true });
    openPathMock.mockResolvedValueOnce('Failed to open path: xdg-open missing');

    const res = await handleShellOpenPath(dir);
    expect(res).toEqual({ ok: false, error: 'Failed to open path: xdg-open missing' });
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'shell:open-path',
        platform: 'linux',
        err: 'Failed to open path: xdg-open missing',
      }),
      expect.stringContaining('shell.openPath returned error'),
    );

    // Also verify one-way IPC registration triggers the same guarded async handler
    warnMock.mockClear();
    openPathMock.mockResolvedValueOnce('xdg-open returned 1');
    const listener = onHandlers.get('shell:open-path')!;
    listener(makeMainEvent(), dir);
    await vi.waitFor(() => {
      expect(warnMock).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'shell:open-path', err: 'xdg-open returned 1' }),
        expect.stringContaining('shell.openPath returned error'),
      );
    });
  });

  it('shell:show-item-in-folder catches exceptions and falls back to shell.openPath(dirname) on Linux when D-Bus is present', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus';
    const file = path.join(tmpDir, 'note.md');
    writeFileSync(file, '# hi', 'utf-8');
    showItemInFolderMock.mockImplementationOnce(() => {
      throw new Error('DBus FileManager1 unavailable');
    });
    openPathMock.mockResolvedValueOnce('');

    const listener = onHandlers.get('shell:show-item-in-folder')!;
    listener(makeMainEvent(), file);

    await vi.waitFor(() => {
      expect(openPathMock).toHaveBeenCalledExactlyOnceWith(realpathSync.native(path.dirname(file)));
    });
    expect(showItemInFolderMock).toHaveBeenCalledExactlyOnceWith(file);
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'shell:show-item-in-folder',
        platform: 'linux',
      }),
      expect.stringContaining('shell.showItemInFolder failed'),
    );

    showItemInFolderMock.mockImplementationOnce(() => {
      throw new Error('DBus unavailable');
    });
    openPathMock.mockResolvedValueOnce('');
    await expect(handleShellShowItemInFolder(file)).resolves.toBeUndefined();
  });

  it('shell:show-item-in-folder falls back directly to shell.openPath(dirname) on Linux without DBUS_SESSION_BUS_ADDRESS', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    delete process.env.DBUS_SESSION_BUS_ADDRESS;
    const file = path.join(tmpDir, 'headless-note.md');
    writeFileSync(file, '# hi', 'utf-8');
    openPathMock.mockResolvedValueOnce('');

    await handleShellShowItemInFolder(file);

    expect(showItemInFolderMock).not.toHaveBeenCalled();
    expect(openPathMock).toHaveBeenCalledExactlyOnceWith(realpathSync.native(path.dirname(file)));
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'shell:show-item-in-folder',
        platform: 'linux',
        err: 'DBUS_SESSION_BUS_ADDRESS unavailable',
      }),
      expect.stringContaining('D-Bus session unavailable'),
    );
  });
});

describe('linuxWindowAndSignals (POSIX signals, icon, safe documents fallback)', () => {
  it('installPosixSignalHandlers initiates graceful quit on first signal and forces cleanup + exit(128+sigNum) on second signal or timeout', async () => {
    const handlers = new Map<string, () => void>();
    const procLike = {
      on: vi.fn((sig: string, fn: () => void) => {
        handlers.set(sig, fn);
        return procLike;
      }),
      off: vi.fn((sig: string) => {
        handlers.delete(sig);
        return procLike;
      }),
    } as unknown as Pick<NodeJS.Process, 'on' | 'off'>;
    const requestAppQuit = vi.fn();
    const forceKillProcesses = vi.fn(async () => {});
    const closeAllDbs = vi.fn();
    const exitApp = vi.fn();

    const dispose = installPosixSignalHandlers({
      platform: 'linux',
      processLike: procLike,
      graceBudgetMs: 1_000,
      hardFallbackExtraMs: 500,
      requestAppQuit,
      forceKillProcesses,
      closeAllDbs,
      exitApp,
    });
    try {
      expect(handlers.has('SIGINT')).toBe(true);
      expect(handlers.has('SIGTERM')).toBe(true);
      expect(handlers.has('SIGHUP')).toBe(true);

      // First SIGTERM triggers graceful app.quit()
      handlers.get('SIGTERM')!();
      expect(requestAppQuit).toHaveBeenCalledOnce();
      expect(exitApp).not.toHaveBeenCalled();

      // Second SIGINT escalates immediately to force cleanup + closeAllDbs + exit(128 + 2)
      handlers.get('SIGINT')!();
      await vi.waitFor(() => {
        expect(exitApp).toHaveBeenCalledExactlyOnceWith(128 + POSIX_SIGNAL_NUMBERS.SIGINT);
      });
      expect(forceKillProcesses).toHaveBeenCalledOnce();
      expect(closeAllDbs).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it('installPosixSignalHandlers defaults hardFallbackMs >= 16s and uninstall clears pending timers cleanly', () => {
    const handlers = new Map<string, () => void>();
    const procLike = {
      on: vi.fn((sig: string, fn: () => void) => {
        handlers.set(sig, fn);
        return procLike;
      }),
      off: vi.fn((sig: string) => {
        handlers.delete(sig);
        return procLike;
      }),
    } as unknown as Pick<NodeJS.Process, 'on' | 'off'>;
    const infoLog = vi.fn();
    const requestAppQuit = vi.fn();
    const exitApp = vi.fn();

    const dispose = installPosixSignalHandlers({
      platform: 'linux',
      processLike: procLike,
      graceBudgetMs: 6_000,
      logger: { info: infoLog, warn: vi.fn() },
      requestAppQuit,
      forceKillProcesses: vi.fn(),
      closeAllDbs: vi.fn(),
      exitApp,
    });
    handlers.get('SIGTERM')!();
    expect(infoLog).toHaveBeenCalledWith(
      expect.objectContaining({ signal: 'SIGTERM', hardFallbackMs: 16_000 }),
      expect.any(String),
    );
    dispose();
    expect(handlers.size).toBe(0);
    expect(exitApp).not.toHaveBeenCalled();
  });

  it('resolveAppIcon prefers Linux build/icons/256x256.png or 512x512.png and falls back to resources/icon.png', () => {
    const base = path.resolve('/fake/app');
    const icon256 = path.join(base, 'build', 'icons', '256x256.png');
    const icon512 = path.join(base, 'build', 'icons', '512x512.png');
    expect(
      resolveAppIcon({ platform: 'linux', baseDir: base, fileExists: (p) => p === icon256 }),
    ).toBe(icon256);
    expect(
      resolveAppIcon({ platform: 'linux', baseDir: base, fileExists: (p) => p === icon512 }),
    ).toBe(icon512);
    expect(resolveAppIcon({ platform: 'linux', baseDir: base, fileExists: () => false })).toBe(
      path.join(base, 'resources', 'icon.png'),
    );
    expect(resolveAppIcon({ platform: 'win32', baseDir: base })).toBe(
      path.join(base, 'resources', 'icon.ico'),
    );
  });

  it('resolveSafeDocumentsDir falls back to homedir/Documents when app.getPath throws or returns homedir', () => {
    const home = '/home/alice';
    expect(
      resolveSafeDocumentsDir({
        platform: 'linux',
        homedir: () => home,
        getDocumentsPath: () => home,
      }),
    ).toBe(path.join(home, 'Documents'));
    expect(
      resolveSafeDocumentsDir({
        platform: 'linux',
        homedir: () => home,
        getDocumentsPath: () => {
          throw new Error('missing');
        },
      }),
    ).toBe(path.join(home, 'Documents'));
    expect(
      resolveSafeDocumentsDir({
        platform: 'linux',
        homedir: () => home,
        getDocumentsPath: () => '/home/alice/Docs',
      }),
    ).toBe('/home/alice/Docs');
  });
});
