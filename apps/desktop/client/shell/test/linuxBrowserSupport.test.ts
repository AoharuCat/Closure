import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _setChromiumLaunchDepsForTest,
  launchOwnedChromium,
} from '@closure/media-research/research/browser/chromium';
import {
  assertOwnedBrowserProfileDir,
  buildLinuxChromiumLaunchConfig,
  discoverLinuxSystemBrowsers,
  hasLinuxGraphicalDisplay,
  isFlatpakBrowserPath,
  isOwnedSnapWorkaroundProfileDir,
  isSnapBrowserPath,
  isUbuntuAppArmorUnprivilegedUsernsRestricted,
  readDevToolsActivePortWsUrl,
  resolveLinuxBrowserProfileDir,
  resolveSnapBrowserPackageName,
} from '@closure/media-research/research/browser/linuxBrowserSupport';
import { rmBestEffort } from './rmBestEffort';

function makeFakeChild(pid = 54321) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

function makeFakeBrowser() {
  const rootCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const pageCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const fakePage = {
    evaluate: vi.fn(async () => ({ x: 0, y: 0 })),
  };
  let pageWaiter: ((page: unknown) => void) | undefined;
  const fakePageSession = {
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      pageCalls.push({ method, params });
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-1' } };
      if (method === 'Page.captureScreenshot')
        return { data: Buffer.from('PNG').toString('base64') };
      return {};
    }),
  };
  const fakeContext = {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    waitForEvent: vi.fn(
      () =>
        new Promise((resolve) => {
          pageWaiter = resolve;
        }),
    ),
    newCDPSession: vi.fn(async () => fakePageSession),
  };
  const fakeRootSession = {
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      rootCalls.push({ method, params });
      if (method === 'Target.createTarget') {
        queueMicrotask(() => pageWaiter?.(fakePage));
        return { targetId: 'target-1' };
      }
      if (method === 'Browser.getWindowForTarget') {
        return {
          windowId: 7,
          bounds: { windowState: 'normal', left: -32000, top: -32000, width: 1280, height: 800 },
        };
      }
      return {};
    }),
  };
  const fakeBrowser = {
    contexts: () => [fakeContext],
    newBrowserCDPSession: vi.fn(async () => fakeRootSession),
    isConnected: vi.fn(() => true),
    close: vi.fn(async () => {}),
  };
  return { fakeBrowser, fakePage, rootCalls, pageCalls };
}

describe('linuxBrowserSupport & Linux Chromium lifecycle', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'closure-linux-browser-'));
  });

  afterEach(() => {
    _setChromiumLaunchDepsForTest(null);
    rmBestEffort(tempDir);
  });

  it('detects AppArmor unprivileged userns restriction, graphical display, Snap & Flatpak browsers', () => {
    expect(
      isUbuntuAppArmorUnprivilegedUsernsRestricted({
        platform: 'linux',
        readFileSync: () => '1\n',
      }),
    ).toBe(true);
    expect(
      isUbuntuAppArmorUnprivilegedUsernsRestricted({
        platform: 'linux',
        readFileSync: () => '0\n',
      }),
    ).toBe(false);
    expect(
      isUbuntuAppArmorUnprivilegedUsernsRestricted({
        platform: 'darwin',
        readFileSync: () => '1\n',
      }),
    ).toBe(false);

    expect(hasLinuxGraphicalDisplay({ DISPLAY: ':0' })).toBe(true);
    expect(hasLinuxGraphicalDisplay({ WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    expect(hasLinuxGraphicalDisplay({ DISPLAY: '   ', WAYLAND_DISPLAY: '' })).toBe(false);

    expect(isSnapBrowserPath('/snap/bin/chromium')).toBe(true);
    expect(isSnapBrowserPath('/var/lib/snapd/snap/bin/brave')).toBe(true);
    expect(isSnapBrowserPath('/usr/bin/chromium', { realpathSync: () => '/usr/bin/snap' })).toBe(
      true,
    );
    expect(
      isSnapBrowserPath('/usr/bin/google-chrome-stable', {
        realpathSync: () => '/opt/google/chrome/chrome',
      }),
    ).toBe(false);

    const fakeSnapShim = path.join(tempDir, 'chromium-browser');
    writeFileSync(fakeSnapShim, '#!/bin/sh\nexec snap run chromium "$@"\n', 'utf8');
    expect(isSnapBrowserPath(fakeSnapShim)).toBe(true);

    expect(isFlatpakBrowserPath('/var/lib/flatpak/exports/bin/org.chromium.Chromium')).toBe(true);
    expect(
      isFlatpakBrowserPath('/home/alice/.local/share/flatpak/exports/bin/com.google.Chrome'),
    ).toBe(true);
    const fakeFlatpakWrapper = path.join(tempDir, 'my-browser');
    writeFileSync(
      fakeFlatpakWrapper,
      '#!/bin/sh\nexec flatpak run org.chromium.Chromium "$@"\n',
      'utf8',
    );
    expect(isFlatpakBrowserPath(fakeFlatpakWrapper)).toBe(true);
    expect(
      isFlatpakBrowserPath('/usr/bin/chromium', {
        realpathSync: () => '/usr/lib/chromium/chromium',
      }),
    ).toBe(false);
  });

  it('relocates Snap Chromium profile dir to ~/snap/chromium/common/closure-research/<id> or emits native install guidance', () => {
    const fakeHome = path.join(tempDir, 'home');
    const snapCommon = path.join(fakeHome, 'snap', 'chromium', 'common');
    const defaultProfile = path.join(
      tempDir,
      'proj',
      '.orison',
      'browser-research',
      '11111111-2222-3333-4444-555555555555',
      'profile',
    );

    // Without ~/snap/chromium/common -> clear actionable error recommending native DEB/RPM Chrome/Chromium
    expect(() =>
      resolveLinuxBrowserProfileDir({
        executablePath: '/snap/bin/chromium',
        defaultProfileDir: defaultProfile,
        sessionId: '11111111-2222-3333-4444-555555555555',
        platform: 'linux',
        homedir: fakeHome,
      }),
    ).toThrow(/Snap.*原生/);

    // With ~/snap/chromium/common present -> relocates safely
    mkdirSync(snapCommon, { recursive: true });
    const relocated = resolveLinuxBrowserProfileDir({
      executablePath: '/snap/bin/chromium',
      defaultProfileDir: defaultProfile,
      sessionId: '11111111-2222-3333-4444-555555555555',
      platform: 'linux',
      homedir: fakeHome,
    });
    expect(relocated.isSnapWorkaround).toBe(true);
    expect(relocated.profileDir).toBe(
      path.join(snapCommon, 'closure-research', '11111111-2222-3333-4444-555555555555'),
    );

    const projectAssert = vi.fn();
    assertOwnedBrowserProfileDir(path.join(tempDir, 'proj'), relocated.profileDir, projectAssert, {
      platform: 'linux',
      homedir: fakeHome,
    });
    expect(projectAssert).not.toHaveBeenCalled();

    // Snap Brave maps to ~/snap/brave/common/closure-research/<id> and passes isOwnedSnapWorkaroundProfileDir
    expect(resolveSnapBrowserPackageName('/snap/bin/brave')).toBe('brave');
    expect(resolveSnapBrowserPackageName('/snap/bin/chromium')).toBe('chromium');
    const braveCommon = path.join(fakeHome, 'snap', 'brave', 'common');
    expect(() =>
      resolveLinuxBrowserProfileDir({
        executablePath: '/snap/bin/brave',
        defaultProfileDir: defaultProfile,
        sessionId: '11111111-2222-3333-4444-555555555555',
        platform: 'linux',
        homedir: fakeHome,
      }),
    ).toThrow(/snap\/brave\/common/);

    mkdirSync(braveCommon, { recursive: true });
    const relocatedBrave = resolveLinuxBrowserProfileDir({
      executablePath: '/snap/bin/brave',
      defaultProfileDir: defaultProfile,
      sessionId: '11111111-2222-3333-4444-555555555555',
      platform: 'linux',
      homedir: fakeHome,
    });
    expect(relocatedBrave).toEqual({
      profileDir: path.join(
        braveCommon,
        'closure-research',
        '11111111-2222-3333-4444-555555555555',
      ),
      isSnapWorkaround: true,
    });
    expect(isOwnedSnapWorkaroundProfileDir(relocatedBrave.profileDir, fakeHome)).toBe(true);
    expect(
      isOwnedSnapWorkaroundProfileDir(
        path.join(braveCommon, 'closure-research', 'nested', 'dir'),
        fakeHome,
      ),
    ).toBe(false);
    expect(
      isOwnedSnapWorkaroundProfileDir(
        path.join(braveCommon, 'closure-research', 'bad!id'),
        fakeHome,
      ),
    ).toBe(false);

    // Native Chrome keeps defaultProfileDir untouched
    const native = resolveLinuxBrowserProfileDir({
      executablePath: '/usr/bin/google-chrome-stable',
      defaultProfileDir: defaultProfile,
      sessionId: '11111111-2222-3333-4444-555555555555',
      platform: 'linux',
      homedir: fakeHome,
      realpathSync: () => '/opt/google/chrome/chrome',
    });
    expect(native).toEqual({ profileDir: defaultProfile, isSnapWorkaround: false });
  });

  it('constructs Linux Chromium launch config for headed, headless, and AppArmor-restricted hosts', () => {
    const profileDir = path.join(tempDir, 'prof');

    const headed = buildLinuxChromiumLaunchConfig({
      executablePath: '/usr/bin/google-chrome-stable',
      profileDir,
      width: 1280,
      height: 800,
      env: { DISPLAY: ':0', PATH: '/usr/bin' },
      isAppArmorRestricted: () => true,
      realpathSync: () => '/opt/google/chrome/chrome',
    });
    expect(headed.headed).toBe(true);
    expect(headed.args).not.toContain('--headless=new');
    expect(headed.args).toContain('--disable-dev-shm-usage');
    expect(headed.args).toContain('--window-position=-32000,-32000');
    expect(headed.args).not.toContain('--no-sandbox');
    expect(headed.env.XDG_CONFIG_HOME).toBe(path.join(profileDir, 'xdg-config'));
    expect(headed.env.XDG_CACHE_HOME).toBe(path.join(profileDir, 'xdg-cache'));

    const headlessUntrusted = buildLinuxChromiumLaunchConfig({
      executablePath: '/opt/custom/chrome',
      profileDir,
      width: 1280,
      height: 800,
      env: { PATH: '/usr/bin' },
      isAppArmorRestricted: () => true,
      realpathSync: () => '/opt/custom/chrome',
    });
    expect(headlessUntrusted.headed).toBe(false);
    expect(headlessUntrusted.args).toContain('--headless=new');
    expect(headlessUntrusted.args).toContain('--disable-gpu');
    expect(headlessUntrusted.args).toContain('--no-sandbox');
  });

  it('parses DevToolsActivePort fallback URLs', async () => {
    const profileDir = path.join(tempDir, 'active-port');
    mkdirSync(profileDir, { recursive: true });
    expect(await readDevToolsActivePortWsUrl(profileDir)).toBeNull();

    writeFileSync(
      path.join(profileDir, 'DevToolsActivePort'),
      '41234\n/devtools/browser/abc-123\n',
      'utf8',
    );
    expect(await readDevToolsActivePortWsUrl(profileDir)).toBe(
      'ws://127.0.0.1:41234/devtools/browser/abc-123',
    );

    writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '41234\n', 'utf8');
    expect(await readDevToolsActivePortWsUrl(profileDir)).toBe('http://127.0.0.1:41234');
  });

  it('supports Linux headed interactive show()/hide(), DevToolsActivePort fallback, and AppArmor sandbox retry', async () => {
    const { fakeBrowser, rootCalls } = makeFakeBrowser();
    const spawnedArgsHistory: string[][] = [];
    const liveChildren = new Map<number, ReturnType<typeof makeFakeChild>>();
    let attempt = 0;

    _setChromiumLaunchDepsForTest({
      platform: 'linux',
      env: { DISPLAY: ':0', PATH: '/usr/bin' },
      isAppArmorUsernsRestricted: () => true,
      posixKillGraceMs: 30,
      posixForceKillMs: 50,
      readDevToolsActivePort: async () =>
        attempt >= 2 ? 'ws://127.0.0.1:49222/devtools/browser/active-port-ok' : null,
      spawn: ((_exe: string, args: readonly string[]) => {
        attempt += 1;
        spawnedArgsHistory.push([...args]);
        const child = makeFakeChild(50000 + attempt);
        liveChildren.set(child.pid, child);
        if (attempt === 1) {
          setTimeout(() => {
            child.stderr.write('No usable sandbox! Update your kernel or AppArmor profile\n');
            child.exitCode = 1;
            child.emit('exit', 1, null);
          }, 5);
        }
        return child;
      }) as never,
      connectOverCDP: (async () => fakeBrowser) as never,
      kill: (pid, signal) => {
        const target = liveChildren.get(Math.abs(pid));
        if (target && target.exitCode === null && target.signalCode === null) {
          const sig = typeof signal === 'string' ? signal : 'SIGTERM';
          target.signalCode = sig;
          setImmediate(() => target.emit('exit', null, sig));
        }
        return true;
      },
    });

    const owned = await launchOwnedChromium({
      backend: 'chrome',
      executablePath: '/usr/bin/google-chrome-stable',
      profileDir: path.join(tempDir, 'linux-headed-prof'),
      signal: new AbortController().signal,
      width: 1280,
      height: 800,
    });

    // First attempt kept sandbox on trusted path; second attempt retried with --no-sandbox and connected via DevToolsActivePort
    expect(spawnedArgsHistory).toHaveLength(2);
    expect(spawnedArgsHistory[0]).not.toContain('--no-sandbox');
    expect(spawnedArgsHistory[1]).toContain('--no-sandbox');

    const page = await owned.createPage();
    await owned.show(page);
    expect(rootCalls.some((c) => c.method === 'Target.activateTarget')).toBe(true);
    expect(
      rootCalls.some(
        (c) =>
          c.method === 'Browser.setWindowBounds' &&
          (c.params?.bounds as { left?: number })?.left === 80,
      ),
    ).toBe(true);

    await owned.hide(page);
    expect(
      rootCalls.some(
        (c) =>
          c.method === 'Browser.setWindowBounds' &&
          (c.params?.bounds as { left?: number })?.left === -32000,
      ),
    ).toBe(true);
    await owned.close();
  });

  it('ranks native DEB/RPM Linux browsers strictly ahead of Snap and Flatpak even when /snap/bin is first in PATH', () => {
    const snapBin = path.join(tempDir, 'snap', 'bin');
    const usrBin = path.join(tempDir, 'usr', 'bin');
    const homeDir = path.join(tempDir, 'home');
    const flatpakBin = path.join(homeDir, '.local', 'share', 'flatpak', 'exports', 'bin');
    for (const dir of [snapBin, usrBin, flatpakBin]) mkdirSync(dir, { recursive: true });

    const snapChromium = path.join(snapBin, 'chromium');
    const ubuntuSnapShim = path.join(usrBin, 'chromium-browser');
    const nativeEdge = path.join(usrBin, 'microsoft-edge');
    const flatpakChrome = path.join(flatpakBin, 'com.google.Chrome');

    writeFileSync(snapChromium, '#!/bin/sh\n', 'utf8');
    writeFileSync(ubuntuSnapShim, '#!/bin/sh\nexec snap run chromium "$@"\n', 'utf8');
    writeFileSync(nativeEdge, '\x7fELF-native-edge', 'utf8');
    writeFileSync(flatpakChrome, '#!/bin/sh\nexec flatpak run com.google.Chrome\n', 'utf8');

    const found = discoverLinuxSystemBrowsers({
      env: { PATH: `${snapBin}${path.delimiter}${usrBin}` },
      homedir: homeDir,
      systemFallbackDirs: [],
      isRegularFile: (p): p is string =>
        Boolean(p && [snapChromium, ubuntuSnapShim, nativeEdge, flatpakChrome].includes(p)),
    });

    // Native Edge MUST come before Ubuntu snap-shim chromium-browser, /snap/bin/chromium, and Flatpak Chrome!
    expect(found[0]).toMatchObject({ backend: 'edge', path: nativeEdge });
    const edgeIdx = found.findIndex((b) => b.path === nativeEdge);
    const snapShimIdx = found.findIndex((b) => b.path === ubuntuSnapShim);
    const snapBinIdx = found.findIndex((b) => b.path === snapChromium);
    const flatpakIdx = found.findIndex((b) => b.path === flatpakChrome);
    expect(edgeIdx).toBeLessThan(snapShimIdx);
    expect(edgeIdx).toBeLessThan(snapBinIdx);
    expect(snapShimIdx).toBeLessThan(flatpakIdx);
    expect(snapBinIdx).toBeLessThan(flatpakIdx);
  });
});
