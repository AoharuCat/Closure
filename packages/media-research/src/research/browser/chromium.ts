import { spawn, type ChildProcess } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from 'playwright-core';
import { sendPosixSignalWithFallback } from '@closure/shared-contracts';
import type { BrowserBackend } from '@closure/shared-contracts/contracts/browser-research';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import { resolveResearchBrowserExecutable } from '../managedTools';
import {
  buildLinuxChromiumLaunchConfig,
  formatLinuxBrowserLaunchError,
  isLinuxSandboxLaunchFailure,
  waitForPosixCdpEndpoint,
} from './linuxBrowserSupport';
import {
  buildPosixChromiumLaunchArgs,
  spawnOwnedMacosBrowser,
  type PosixPsProbeDeps,
} from '@closure/shell-core/platform/adapter/darwin/browserProcess';
import { DARWIN_BROWSER_APP_SPECS as MACOS_BROWSER_APP_SPECS } from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import { raceAbort } from './network';
import {
  spawnOwnedWindowsBrowser,
  BrowserTerminationError,
} from '@closure/shell-core/platform/adapter/win32/browserProcess';
export { BrowserTerminationError } from '@closure/shell-core/platform/adapter/win32/browserProcess';

export interface ChromiumLaunchTestDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawn;
  kill?: (pid: number, signal?: NodeJS.Signals | number) => boolean;
  connectOverCDP?: (endpointURL: string, options?: { timeout?: number }) => Promise<Browser>;
  isAppArmorUsernsRestricted?: () => boolean;
  readDevToolsActivePort?: (profileDir: string) => Promise<string | null>;
  readFileFn?: (filePath: string, encoding: 'utf8') => Promise<string>;
  execFileAsyncFn?: PosixPsProbeDeps['execFileAsyncFn'];
  posixKillGraceMs?: number;
  posixForceKillMs?: number;
  posixLaunchDeadlineMs?: number;
}

let testDepsOverride: ChromiumLaunchTestDeps | null = null;

export function _setChromiumLaunchDepsForTest(override: ChromiumLaunchTestDeps | null): void {
  testDepsOverride = override;
}

function currentLaunchDeps() {
  return {
    platform: testDepsOverride?.platform ?? process.platform,
    env: testDepsOverride?.env ?? process.env,
    spawn: testDepsOverride?.spawn,
    kill: testDepsOverride?.kill,
    readFileFn: testDepsOverride?.readFileFn,
    execFileAsyncFn: testDepsOverride?.execFileAsyncFn,
    connectOverCDP:
      testDepsOverride?.connectOverCDP ??
      ((endpointURL: string, options?: { timeout?: number }) =>
        chromium.connectOverCDP(endpointURL, options)),
    isAppArmorUsernsRestricted: testDepsOverride?.isAppArmorUsernsRestricted,
    readDevToolsActivePort: testDepsOverride?.readDevToolsActivePort,
    posixKillGraceMs: testDepsOverride?.posixKillGraceMs ?? 3000,
    posixForceKillMs: testDepsOverride?.posixForceKillMs ?? 3000,
    posixLaunchDeadlineMs: testDepsOverride?.posixLaunchDeadlineMs ?? 30000,
  };
}

export interface BrowserLaunchOptions {
  backend: BrowserBackend;
  profileDir: string;
  signal: AbortSignal;
  width: number;
  height: number;
  executablePath?: string;
  /** Optional backend is disabled until the host has qualified the exact binary/route. */
  cloakQualification?: { executablePath: string; evidenceRef: string };
}
export interface OwnedChromium {
  browser: Browser;
  context: BrowserContext;
  createPage(): Promise<Page>;
  capture(
    page: Page,
    clip?: { x: number; y: number; width: number; height: number },
  ): Promise<Buffer>;
  show(page: Page): Promise<void>;
  hide(page: Page): Promise<void>;
  close(): Promise<void>;
}

async function launchOwnedPosixChromium(
  options: BrowserLaunchOptions,
  executable: string,
  deps: ReturnType<typeof currentLaunchDeps>,
  disableSandboxFallback = false,
): Promise<OwnedChromium> {
  const isDarwin = deps.platform === 'darwin';
  const isLinux = deps.platform === 'linux';
  const linuxCfg = isLinux
    ? buildLinuxChromiumLaunchConfig({
        executablePath: executable,
        profileDir: options.profileDir,
        width: options.width,
        height: options.height,
        env: deps.env,
        disableSandboxFallback,
        isAppArmorRestricted: deps.isAppArmorUsernsRestricted,
      })
    : undefined;
  const headed = isDarwin || Boolean(linuxCfg?.headed);

  let stderrTail = '';
  let macosProc: ReturnType<typeof spawnOwnedMacosBrowser> | undefined;
  let waitForEndpoint: () => Promise<string>;
  let closeProcess: () => Promise<void>;

  if (isDarwin) {
    const posixArgs = buildPosixChromiumLaunchArgs({
      profileDir: options.profileDir,
      width: options.width,
      height: options.height,
      platform: deps.platform,
      headless: false,
    });
    const proc = spawnOwnedMacosBrowser(executable, posixArgs, {
      platform: deps.platform,
      spawn: deps.spawn,
      killFn: deps.kill,
      execFileAsyncFn: deps.execFileAsyncFn,
      readFileFn: deps.readFileFn,
      killGraceMs: deps.posixKillGraceMs,
      forceKillMs: deps.posixForceKillMs,
    });
    macosProc = proc;
    waitForEndpoint = () =>
      proc.waitForCdpEndpoint(options.profileDir, deps.posixLaunchDeadlineMs, options.signal);
    closeProcess = () => proc.close();
  } else {
    const posixArgs =
      linuxCfg?.args ??
      buildPosixChromiumLaunchArgs({
        profileDir: options.profileDir,
        width: options.width,
        height: options.height,
        platform: deps.platform,
        headless: true,
      });
    const spawnFn = deps.spawn ?? spawn;
    const killFn =
      deps.kill ?? ((pid: number, signal?: NodeJS.Signals | number) => process.kill(pid, signal));
    const child: ChildProcess = spawnFn(executable, posixArgs, {
      detached: true,
      ...(linuxCfg ? { env: linuxCfg.env } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const untrackChild = activeChildGroups.track(
      child.pid,
      isLinux ? 'research-browser-linux' : 'research-browser-posix',
    );

    let exitedFlag = child.exitCode !== null || child.signalCode !== null;
    if (exitedFlag) untrackChild();
    let spawnErr: Error | undefined;
    let streamOutput = '';
    let resolveWs!: (wsUrl: string) => void;
    let rejectWs!: (error: Error) => void;
    const wsReady = new Promise<string>((resolve, reject) => {
      resolveWs = resolve;
      rejectWs = reject;
    });
    void wsReady.catch(() => undefined);

    const exited = new Promise<void>((resolve) => {
      if (exitedFlag) {
        resolve();
        return;
      }
      const markDone = () => {
        exitedFlag = true;
        untrackChild();
        resolve();
      };
      child.once('exit', (code, sig) => {
        markDone();
        const base = `Owned POSIX browser exited before CDP (${code ?? sig}): ${stderrTail.trim()}`;
        rejectWs(
          new Error(
            isLinux
              ? formatLinuxBrowserLaunchError(base, {
                  executablePath: executable,
                  stderr: stderrTail,
                  appArmorRestricted: Boolean(linuxCfg?.appArmorRestricted),
                })
              : base,
          ),
        );
      });
      child.once('error', (err) => {
        spawnErr = err;
        markDone();
        rejectWs(err);
      });
    });

    const onChunk = (chunk: Buffer | string, isStderr: boolean) => {
      const text = chunk.toString();
      if (isStderr) stderrTail = (stderrTail + text).slice(-16384);
      streamOutput = (streamOutput + text).slice(-16384);
      const match = /DevTools listening on (ws:\/\/[^\r\n\s]+)/.exec(streamOutput);
      if (match?.[1]) resolveWs(match[1]);
    };
    child.stderr?.on('data', (chunk) => onChunk(chunk, true));
    child.stdout?.on('data', (chunk) => onChunk(chunk, false));

    const waitForExit = async (ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          exited,
          new Promise<void>((r) => {
            timer = setTimeout(r, ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    waitForEndpoint = async () => {
      if (spawnErr) throw spawnErr;
      return waitForPosixCdpEndpoint({
        wsReady,
        profileDir: options.profileDir,
        deadlineMs: deps.posixLaunchDeadlineMs,
        isExited: () => exitedFlag,
        readDevToolsActivePort: deps.readDevToolsActivePort,
      });
    };

    closeProcess = async () => {
      try {
        if (!exitedFlag && typeof child.pid === 'number' && child.pid > 0) {
          sendPosixSignalWithFallback(child.pid, 'SIGTERM', { killFn, detachedGroup: true });
          await waitForExit(deps.posixKillGraceMs);
          if (!exitedFlag) {
            sendPosixSignalWithFallback(child.pid, 'SIGKILL', { killFn, detachedGroup: true });
            await waitForExit(deps.posixForceKillMs);
            if (!exitedFlag) {
              throw new BrowserTerminationError(
                'Owned POSIX browser process group did not finish before shutdown deadline',
              );
            }
          }
        }
      } finally {
        untrackChild();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    };
  }

  let browser: Browser | undefined;
  let root: CDPSession | undefined;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        if (root && browser?.isConnected()) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              root.send('Browser.close'),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 2000);
              }),
            ]);
          } catch {
            /* Closing the browser can close CDP before its command reply. */
          } finally {
            clearTimeout(timer);
          }
        }
        const failures: unknown[] = [];
        try {
          if (browser) await browser.close();
        } catch (error) {
          failures.push(error);
        }
        try {
          await closeProcess();
        } catch (error) {
          failures.push(error);
        }
        if (failures.length)
          throw new AggregateError(failures, 'Owned browser disconnect/termination failed');
      } catch (error) {
        throw new BrowserTerminationError('Owned browser process termination failed', {
          cause: error,
        });
      }
    })());

  try {
    const cdpEndpoint = await raceAbort(options.signal, waitForEndpoint);

    browser = await deps.connectOverCDP(cdpEndpoint, { timeout: 15000 });
    options.signal.throwIfAborted();
    root = await browser.newBrowserCDPSession();

    // Adopt the live CDP root and helper PIDs (critical on macOS where Chrome/Arc can relaunch).
    if (macosProc) {
      try {
        const processInfo = await root.send('SystemInfo.getProcessInfo');
        const browserPid = Number(
          processInfo?.processInfo?.find((info) => info.type === 'browser')?.id,
        );
        if (Number.isSafeInteger(browserPid) && browserPid > 0) {
          const allPids = (processInfo.processInfo ?? [])
            .map((info) => Number(info.id))
            .filter((id) => Number.isSafeInteger(id) && id > 0);
          await macosProc.attach(browserPid, allPids);
        }
      } catch {
        // Some Chromium derivatives / minimal test mocks omit SystemInfo.getProcessInfo;
        // the spawned detached process group remains tracked and reaped via activeChildGroups.
      }
    }

    const context = browser.contexts()[0];
    if (!context) throw new Error('Owned browser CDP context unavailable');
    await root.send('Browser.setDownloadBehavior', { behavior: 'deny' });
    context.setDefaultTimeout(10000);
    context.setDefaultNavigationTimeout(45000);

    const pageSessions = new Map<Page, CDPSession>();
    let windowCreated = false;
    const pageSession = async (page: Page) => {
      let session = pageSessions.get(page);
      if (!session) {
        session = await context.newCDPSession(page);
        pageSessions.set(page, session);
      }
      return session;
    };
    const windowFor = async (page: Page) => {
      const info = await (await pageSession(page)).send('Target.getTargetInfo');
      const result = await root!.send('Browser.getWindowForTarget', {
        targetId: info.targetInfo.targetId,
      });
      return { ...result, targetId: info.targetInfo.targetId };
    };

    const owned: OwnedChromium = {
      browser,
      context,
      async createPage() {
        options.signal.throwIfAborted();
        const pending = context.waitForEvent('page', { timeout: 10000 });
        if (headed) {
          await root!.send('Target.createTarget', {
            url: 'about:blank',
            background: true,
            newWindow: !windowCreated,
            ...(!windowCreated
              ? {
                  windowState: 'normal' as const,
                  left: -32000,
                  top: -32000,
                  width: options.width,
                  height: options.height,
                }
              : {}),
          });
          windowCreated = true;
        } else {
          await root!.send('Target.createTarget', {
            url: 'about:blank',
            background: true,
            width: options.width,
            height: options.height,
          });
        }
        const page = await pending;
        const session = await pageSession(page);
        await session.send('Network.enable');
        await session.send('Network.setBypassServiceWorker', { bypass: true });
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: options.width,
          height: options.height,
          deviceScaleFactor: 1,
          mobile: false,
        });
        if (isDarwin) {
          await owned.hide(page).catch(() => undefined);
        } else if (headed) {
          await owned.hide(page);
        }
        return page;
      },
      async show(page) {
        if (!headed) {
          throw new Error(
            isLinux
              ? 'Experimental headless browser on macOS/Linux does not support interactive window takeover (no DISPLAY/WAYLAND_DISPLAY graphical session detected)'
              : 'Experimental headless browser on macOS/Linux does not support interactive window takeover',
          );
        }
        const win = await windowFor(page);
        await root!.send('Browser.setWindowBounds', {
          windowId: win.windowId,
          bounds: { windowState: 'normal' },
        });
        await root!.send('Browser.setWindowBounds', {
          windowId: win.windowId,
          bounds: { left: 80, top: 80, width: options.width, height: options.height },
        });
        await root!.send('Target.activateTarget', { targetId: win.targetId });
      },
      async capture(page, clip) {
        const session = await pageSession(page);
        const scroll = clip ? await page.evaluate(() => ({ x: scrollX, y: scrollY })) : undefined;
        const result = await session.send('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: false,
          ...(clip
            ? { clip: { ...clip, x: clip.x + scroll!.x, y: clip.y + scroll!.y, scale: 1 } }
            : {}),
        });
        return Buffer.from(result.data, 'base64');
      },
      async hide(page) {
        if (!headed) return;
        const win = await windowFor(page);
        if (win.bounds.windowState !== 'normal') {
          await root!.send('Browser.setWindowBounds', {
            windowId: win.windowId,
            bounds: { windowState: 'normal' },
          });
        }
        await root!.send('Browser.setWindowBounds', {
          windowId: win.windowId,
          bounds: { left: -32000, top: -32000, width: options.width, height: options.height },
        });
      },
      async close() {
        await close();
      },
    };
    return owned;
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new BrowserTerminationError('Owned browser launch cleanup failed', {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    if (
      isLinux &&
      !disableSandboxFallback &&
      !linuxCfg?.appArmorSandboxFallback &&
      !options.signal.aborted &&
      isLinuxSandboxLaunchFailure(stderrTail)
    ) {
      return launchOwnedPosixChromium(options, executable, deps, true);
    }
    throw error;
  }
}

/** Owned, headed Chromium over CDP on Windows; experimental headless CDP browser on macOS/Linux. */
export async function launchOwnedChromium(options: BrowserLaunchOptions): Promise<OwnedChromium> {
  options.signal.throwIfAborted();
  if (options.backend === 'cloak' && !options.cloakQualification?.evidenceRef)
    throw new Error('Cloak backend requires explicit binary and qualification');
  const executable =
    options.backend === 'cloak'
      ? options.cloakQualification!.executablePath
      : (options.executablePath ?? (await findExecutable(options.backend)));
  options.signal.throwIfAborted();
  const deps = currentLaunchDeps();
  if (deps.platform !== 'win32') {
    return launchOwnedPosixChromium(options, executable, deps);
  }
  const child = await spawnOwnedWindowsBrowser(executable, [
    `--user-data-dir=${options.profileDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-startup-window',
    '--window-position=-32000,-32000',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-component-update',
    '--disable-breakpad',
    // Route fulfillment supplies the HTTP bytes. Unintercepted native egress fails at this
    // dead proxy instead of opening a second, unguarded browser network stack.
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ]);
  let browser: Browser | undefined;
  let root: CDPSession | undefined;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        // Ask this CDP-owned browser to release its profile normally. The job is
        // still the mandatory force/drain barrier when the browser is unresponsive.
        if (root && browser?.isConnected()) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              root.send('Browser.close'),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 2000);
              }),
            ]);
          } catch {
            /* Closing the browser can close CDP before its command reply. */
          } finally {
            clearTimeout(timer);
          }
        }
        // Drop CDP before waiting on native process I/O teardown. The job/retained
        // handles keep ownership independently of this connection, including a
        // relaunch and descendants, so disconnecting cannot lose the quit barrier.
        const failures: unknown[] = [];
        try {
          if (browser) await browser.close();
        } catch (error) {
          failures.push(error);
        }
        try {
          await child.close();
        } catch (error) {
          failures.push(error);
        }
        if (failures.length)
          throw new AggregateError(failures, 'Owned browser disconnect/termination failed');
      } catch (error) {
        throw new BrowserTerminationError('Owned browser process termination failed', {
          cause: error,
        });
      }
    })());
  // Runtime shutdown joins the launcher before closing its driver. Launch-time
  // aborts enter the catch cleanup below, after all acquired resources are known.
  try {
    const port = await raceAbort(options.signal, async () => {
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        options.signal.throwIfAborted();
        if (child.exitCode !== null)
          throw new Error(`Owned browser exited before CDP: ${child.exitCode}`);
        try {
          const content = await readFile(
            path.join(options.profileDir, 'DevToolsActivePort'),
            'utf8',
          );
          const value = Number(content.split('\n')[0]);
          if (Number.isInteger(value) && value > 0 && value <= 65535) return value;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'EPERM')
            throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('Owned browser did not publish loopback CDP before launch deadline');
    });
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 15000 });
    options.signal.throwIfAborted();
    root = await browser.newBrowserCDPSession();
    const processInfo = await root.send('SystemInfo.getProcessInfo');
    const browserPid = Number(processInfo.processInfo.find((info) => info.type === 'browser')?.id);
    if (!Number.isSafeInteger(browserPid) || browserPid <= 0)
      throw new Error('Owned browser PID is unavailable');
    // Chrome can relaunch its initial executable. Qualify/adopt the actual CDP
    // root and its already-created processes before any page actions are allowed.
    await child.attach(
      browserPid,
      processInfo.processInfo.map((info) => Number(info.id)),
    );
    const context = browser.contexts()[0];
    if (!context) throw new Error('Owned browser CDP context unavailable');
    await root.send('Browser.setDownloadBehavior', { behavior: 'deny' });
    context.setDefaultTimeout(10000);
    context.setDefaultNavigationTimeout(45000);
    const pageSessions = new Map<Page, CDPSession>();
    let windowCreated = false;
    const pageSession = async (page: Page) => {
      let session = pageSessions.get(page);
      if (!session) {
        session = await context.newCDPSession(page);
        pageSessions.set(page, session);
      }
      return session;
    };
    const windowFor = async (page: Page) => {
      const info = await (await pageSession(page)).send('Target.getTargetInfo');
      const result = await root!.send('Browser.getWindowForTarget', {
        targetId: info.targetInfo.targetId,
      });
      return { ...result, targetId: info.targetInfo.targetId };
    };
    const owned: OwnedChromium = {
      browser,
      context,
      async createPage() {
        options.signal.throwIfAborted();
        const pending = context.waitForEvent('page', { timeout: 10000 });
        // Normal offscreen windows paint; minimized windows can stall screenshot forever.
        // Subsequent pages are background TABS in the same owned window.
        // Creating another normal OS window can activate Chrome on Windows.
        await root!.send('Target.createTarget', {
          url: 'about:blank',
          background: true,
          newWindow: !windowCreated,
          ...(!windowCreated
            ? {
                windowState: 'normal' as const,
                left: -32000,
                top: -32000,
                width: options.width,
                height: options.height,
              }
            : {}),
        });
        windowCreated = true;
        const page = await pending;
        const session = await pageSession(page);
        await session.send('Network.enable');
        await session.send('Network.setBypassServiceWorker', { bypass: true });
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: options.width,
          height: options.height,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await owned.hide(page);
        return page;
      },
      async show(page) {
        const window = await windowFor(page);
        await root!.send('Browser.setWindowBounds', {
          windowId: window.windowId,
          bounds: { windowState: 'normal' },
        });
        await root!.send('Browser.setWindowBounds', {
          windowId: window.windowId,
          bounds: { left: 80, top: 80, width: options.width, height: options.height },
        });
        await root!.send('Target.activateTarget', { targetId: window.targetId });
      },
      async capture(page, clip) {
        const session = await pageSession(page);
        const scroll = clip ? await page.evaluate(() => ({ x: scrollX, y: scrollY })) : undefined;
        const result = await session.send('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: false,
          ...(clip
            ? { clip: { ...clip, x: clip.x + scroll!.x, y: clip.y + scroll!.y, scale: 1 } }
            : {}),
        });
        return Buffer.from(result.data, 'base64');
      },
      async hide(page) {
        const window = await windowFor(page);
        if (window.bounds.windowState !== 'normal')
          await root!.send('Browser.setWindowBounds', {
            windowId: window.windowId,
            bounds: { windowState: 'normal' },
          });
        await root!.send('Browser.setWindowBounds', {
          windowId: window.windowId,
          bounds: { left: -32000, top: -32000, width: options.width, height: options.height },
        });
      },
      async close() {
        await close();
      },
    };
    return owned;
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new BrowserTerminationError('Owned browser launch cleanup failed', {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    throw error;
  }
}

export async function findExecutable(backend: 'chrome' | 'edge'): Promise<string> {
  const discovered = resolveResearchBrowserExecutable(backend);
  if (discovered) return discovered;
  const platform = currentLaunchDeps().platform;
  if (platform === 'win32') {
    const roots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA,
    ].filter((item): item is string => !!item);
    for (const root of roots) {
      const file = path.join(
        root,
        backend === 'chrome'
          ? 'Google/Chrome/Application/chrome.exe'
          : 'Microsoft/Edge/Application/msedge.exe',
      );
      try {
        if ((await stat(file)).isFile()) return file;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  } else if (platform === 'darwin') {
    const appRoots = [
      '/Applications',
      path.posix.join(os.homedir().replace(/\\/g, '/'), 'Applications'),
    ];
    const ordered = [
      ...MACOS_BROWSER_APP_SPECS.filter((s) => s.backend === backend),
      ...MACOS_BROWSER_APP_SPECS.filter((s) => s.backend !== backend),
    ];
    for (const root of appRoots) {
      for (const spec of ordered) {
        const file = path.posix.join(root, spec.bundle, 'Contents', 'MacOS', spec.executableName);
        try {
          if ((await stat(file)).isFile()) return file;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
  }
  throw new Error(
    `${backend} is not installed at a qualified path; configure an installed browser explicitly in 「设置 → 联网研究」`,
  );
}
