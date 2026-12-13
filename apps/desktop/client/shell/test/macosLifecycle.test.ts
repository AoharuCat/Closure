import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachWindowCloseGuard,
  type CloseGuardIpcLike,
  type CloseGuardWindowLike,
} from '../main/lifecycle/mainShutdownCoordinator';
import {
  LIGHT_OPAQUE_BACKGROUND,
  MACOS_DARK_OPAQUE_BACKGROUND,
  createMacosLifecycleController,
  resolveOpaqueWindowBackground,
} from '../main/platform/macosLifecycle';

function createCloseGuardHarness() {
  let destroyed = false;
  const winListeners: Record<string, Array<(...args: any[]) => void>> = {};
  const wcListeners: Record<string, Array<(...args: any[]) => void>> = {};
  const ipcListeners: Record<string, Array<(...args: any[]) => void>> = {};
  const sentChannels: string[] = [];
  const mainFrame = { id: 'main-frame', isDestroyed: () => false };

  const webContents = {
    mainFrame,
    isDestroyed: () => destroyed,
    isCrashed: () => false,
    send: (ch: string) => {
      sentChannels.push(ch);
    },
    on: (ev: string, fn: (...args: any[]) => void) => {
      (wcListeners[ev] ??= []).push(fn);
    },
  };

  const win: CloseGuardWindowLike = {
    webContents,
    isDestroyed: () => destroyed,
    close: () => {
      let prevented = false;
      const e = {
        preventDefault: () => {
          prevented = true;
        },
      };
      for (const fn of winListeners['close'] ?? []) fn(e);
      if (!prevented) {
        destroyed = true;
        for (const fn of winListeners['closed'] ?? []) fn();
      }
    },
    on: (ev: string, fn: (...args: any[]) => void) => {
      (winListeners[ev] ??= []).push(fn);
    },
  };

  const ipc: CloseGuardIpcLike = {
    on: (ch, fn) => {
      (ipcListeners[ch] ??= []).push(fn);
    },
    removeListener: (ch, fn) => {
      const list = ipcListeners[ch];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  return {
    win,
    ipc,
    sentChannels,
    emitRenderProcessGone: () => {
      for (const fn of wcListeners['render-process-gone'] ?? []) fn();
    },
    emitCloseConfirmed: () => {
      for (const fn of ipcListeners['app:close-confirmed'] ?? [])
        fn({ sender: webContents, senderFrame: mainFrame });
    },
    emitCloseCancelled: () => {
      for (const fn of ipcListeners['app:close-cancelled'] ?? [])
        fn({ sender: webContents, senderFrame: mainFrame });
    },
  };
}

describe('macosLifecycle controller', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes Cmd+Q in a single press after renderer confirms close despite e.preventDefault()', () => {
    const lifecycle = createMacosLifecycleController();
    const harness = createCloseGuardHarness();
    const requestQuit = vi.fn();
    let shutdownStarted = false;

    attachWindowCloseGuard(harness.win, harness.ipc, {
      onCloseCancelled: () => lifecycle.cancelQuitIntent(),
      onClosed: () => {
        lifecycle.handleWindowClosed({
          platform: 'darwin',
          isShutdownStarted: () => shutdownStarted,
          requestQuit: () => {
            requestQuit();
            shutdownStarted = true;
          },
        });
      },
    });

    // User presses Cmd+Q: Electron emits before-quit, then tries to close the window.
    lifecycle.markBeforeQuit();
    expect(lifecycle.isQuitting()).toBe(true);
    harness.win.close();
    expect(harness.sentChannels).toEqual(['app:before-close']);
    expect(harness.win.isDestroyed()).toBe(false);
    expect(requestQuit).not.toHaveBeenCalled();

    // Renderer confirms close -> window closes -> controller re-triggers app.quit() automatically!
    harness.emitCloseConfirmed();
    expect(harness.win.isDestroyed()).toBe(true);
    expect(requestQuit).toHaveBeenCalledTimes(1);
  });

  it('clears quit intent on cancel so a subsequent red traffic-light close stays resident in Dock', () => {
    const lifecycle = createMacosLifecycleController();
    const harness = createCloseGuardHarness();
    const requestQuit = vi.fn();

    attachWindowCloseGuard(harness.win, harness.ipc, {
      onCloseCancelled: () => lifecycle.cancelQuitIntent(),
      onClosed: () => {
        const outcome = lifecycle.handleWindowClosed({
          platform: 'darwin',
          isShutdownStarted: () => false,
          requestQuit,
        });
        expect(outcome).toBe('stay-in-dock');
      },
    });

    // Step 1: Cmd+Q -> user clicks Cancel in unsaved-work dialog
    lifecycle.markBeforeQuit();
    harness.win.close();
    harness.emitCloseCancelled();
    expect(lifecycle.isQuitting()).toBe(false);
    expect(harness.win.isDestroyed()).toBe(false);
    expect(requestQuit).not.toHaveBeenCalled();

    // Step 2: Later user clicks red traffic-light button -> confirms -> window closes, stays in Dock
    harness.win.close();
    harness.emitCloseConfirmed();
    expect(harness.win.isDestroyed()).toBe(true);
    expect(requestQuit).not.toHaveBeenCalled();
  });

  it('still completes Cmd+Q when renderer crashes or confirmation times out', async () => {
    // 1. Crash path
    {
      const lifecycle = createMacosLifecycleController();
      const harness = createCloseGuardHarness();
      const requestQuit = vi.fn();

      attachWindowCloseGuard(harness.win, harness.ipc, {
        onCloseCancelled: () => lifecycle.cancelQuitIntent(),
        onClosed: () => {
          lifecycle.handleWindowClosed({
            platform: 'darwin',
            isShutdownStarted: () => false,
            requestQuit,
          });
        },
      });

      lifecycle.markBeforeQuit();
      harness.win.close();
      harness.emitRenderProcessGone();
      expect(harness.win.isDestroyed()).toBe(true);
      expect(requestQuit).toHaveBeenCalledTimes(1);
    }

    // 2. Timeout force-close path
    {
      vi.useFakeTimers();
      const lifecycle = createMacosLifecycleController();
      const harness = createCloseGuardHarness();
      const requestQuit = vi.fn();

      attachWindowCloseGuard(harness.win, harness.ipc, {
        timeoutMs: 4_000,
        onCloseCancelled: () => lifecycle.cancelQuitIntent(),
        onClosed: () => {
          lifecycle.handleWindowClosed({
            platform: 'darwin',
            isShutdownStarted: () => false,
            requestQuit,
          });
        },
      });

      lifecycle.markBeforeQuit();
      harness.win.close();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(harness.win.isDestroyed()).toBe(true);
      expect(requestQuit).toHaveBeenCalledTimes(1);
    }
  });

  it('requests quit normally on non-darwin and skips duplicate quit once shutdown started', () => {
    const lifecycle = createMacosLifecycleController();
    const requestQuit = vi.fn();

    expect(
      lifecycle.handleWindowClosed({
        platform: 'win32',
        isShutdownStarted: () => false,
        requestQuit,
      }),
    ).toBe('quit-requested');
    expect(requestQuit).toHaveBeenCalledTimes(1);

    requestQuit.mockClear();
    expect(
      lifecycle.handleWindowClosed({
        platform: 'darwin',
        isShutdownStarted: () => true,
        requestQuit,
      }),
    ).toBe('shutdown-already-started');
    expect(requestQuit).not.toHaveBeenCalled();
  });

  it('handles macOS Dock activate: creates window when 0 windows, restores minimized, ignores during shutdown/smoke/quit', () => {
    const lifecycle = createMacosLifecycleController();
    const createWindow = vi.fn();
    const focusApp = vi.fn();

    // 0 windows -> creates window
    expect(
      lifecycle.handleActivate({
        platform: 'darwin',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: false,
        getMainWindow: () => null,
        getAllWindowCount: () => 0,
        createWindow,
        focusApp,
      }),
    ).toBe('created');
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(focusApp).toHaveBeenCalledTimes(1);

    // Shutdown started -> refuses to create window
    createWindow.mockClear();
    focusApp.mockClear();
    expect(
      lifecycle.handleActivate({
        platform: 'darwin',
        isShutdownStarted: () => true,
        isBackgroundOrSmoke: false,
        getMainWindow: () => null,
        getAllWindowCount: () => 0,
        createWindow,
        focusApp,
      }),
    ).toBe('ignored');
    expect(createWindow).not.toHaveBeenCalled();

    // Background / smoke mode -> refuses to create or focus
    expect(
      lifecycle.handleActivate({
        platform: 'darwin',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: true,
        getMainWindow: () => null,
        getAllWindowCount: () => 0,
        createWindow,
        focusApp,
      }),
    ).toBe('ignored');
    expect(createWindow).not.toHaveBeenCalled();

    // Existing minimized window -> restore + show + focus + focusApp
    const minimizedWin = {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
    };
    expect(
      lifecycle.handleActivate({
        platform: 'darwin',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: false,
        getMainWindow: () => minimizedWin,
        getAllWindowCount: () => 1,
        createWindow,
        focusApp,
      }),
    ).toBe('focused');
    expect(minimizedWin.restore).toHaveBeenCalledTimes(1);
    expect(minimizedWin.show).toHaveBeenCalledTimes(1);
    expect(minimizedWin.focus).toHaveBeenCalledTimes(1);
    expect(focusApp).toHaveBeenCalledTimes(1);

    // Active quit intent with 0 windows -> refuses to resurrect window
    lifecycle.markBeforeQuit();
    createWindow.mockClear();
    expect(
      lifecycle.handleActivate({
        platform: 'darwin',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: false,
        getMainWindow: () => null,
        getAllWindowCount: () => 0,
        createWindow,
        focusApp,
      }),
    ).toBe('ignored');
    expect(createWindow).not.toHaveBeenCalled();
  });

  it('recreates main window on macOS second-instance when Dock-resident (mainWindow === null)', () => {
    const lifecycle = createMacosLifecycleController();
    const createWindow = vi.fn();
    const focusApp = vi.fn();

    expect(
      lifecycle.handleSecondInstance({
        platform: 'darwin',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: false,
        getMainWindow: () => null,
        createWindow,
        focusApp,
      }),
    ).toBe('created');
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(focusApp).toHaveBeenCalledTimes(1);

    // Non-darwin does not create window when mainWindow is null
    createWindow.mockClear();
    expect(
      lifecycle.handleSecondInstance({
        platform: 'win32',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: false,
        getMainWindow: () => null,
        createWindow,
        focusApp,
      }),
    ).toBe('ignored');
    expect(createWindow).not.toHaveBeenCalled();

    // Background mode ignores second-instance
    expect(
      lifecycle.handleSecondInstance({
        platform: 'darwin',
        isShutdownStarted: () => false,
        isBackgroundOrSmoke: true,
        getMainWindow: () => null,
        createWindow,
        focusApp,
      }),
    ).toBe('ignored');
    expect(createWindow).not.toHaveBeenCalled();
  });

  it('resolves dark-safe opaque window background to prevent macOS dark-mode white flash', () => {
    expect(resolveOpaqueWindowBackground(true)).toBe(MACOS_DARK_OPAQUE_BACKGROUND);
    expect(resolveOpaqueWindowBackground(true)).toBe('#1a1c1b');
    expect(resolveOpaqueWindowBackground(false)).toBe(LIGHT_OPAQUE_BACKGROUND);
    expect(resolveOpaqueWindowBackground(false)).toBe('#faf9f7');
  });

  it('wires all 5 IPC teardown registrations to will-quit instead of before-quit so cancelled Cmd+Q keeps IPC alive', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const onceFiles = [
      '../main/atlas/syncConflictInboxIpc.ts',
      '../main/atlas/atlasEcosystemIpc.ts',
      '../main/characterGraph/registration.ts',
      '../main/atlas/registration.ts',
    ];
    for (const rel of onceFiles) {
      const src = readFileSync(resolve(here, rel), 'utf8');
      expect(src, `${rel} must register will-quit`).toContain("app.once('will-quit', dispose)");
      expect(src, `${rel} must remove will-quit`).toContain(
        "app.removeListener('will-quit', dispose)",
      );
      expect(src, `${rel} must not dispose IPC on before-quit`).not.toContain("'before-quit'");
    }
    const codexSrc = readFileSync(resolve(here, '../main/ipc/codexLoginIpc.ts'), 'utf8');
    expect(codexSrc).toContain("app.on('will-quit',");
    expect(codexSrc).not.toContain("'before-quit'");
  });
});
