import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import {
  DEFAULT_MANAGED_TOOL_PROBE_TIMEOUT_MS,
  MACOS_YTDLP_PROBE_TIMEOUT_MS,
  augmentMacosExecutionErrorWithQuarantine,
  getMacosWhisperModelDirs,
  resolveManagedToolProbeTimeoutMs,
} from '@closure/shell-core/platform/adapter/darwin/quarantineTools';
import { MACOS_QUARANTINE_ATTR } from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import {
  MACOS_BROWSER_APP_SPECS,
  MACOS_KEYCHAIN_SUPPRESSION_FLAGS,
  buildPosixChromiumLaunchArgs,
  parsePosixPsOutput,
  probePosixProcessAlive,
  probePosixProcessIds,
  readDevToolsActivePort,
  spawnOwnedMacosBrowser,
} from '@closure/shell-core/platform/adapter/darwin/browserProcess';
import {
  formatMacosQuarantineGuidance,
  inspectMacosQuarantineAsync,
} from './platform/adapterTestShims';
import {
  _setChromiumLaunchDepsForTest,
  launchOwnedChromium,
} from '@closure/media-research/research/browser/chromium';
import {
  _resetManagedToolsStateForTest,
  _setManagedToolsDepsForTest,
  _setManagedToolsRootForTest,
  getManagedToolsSnapshotSync,
  isAllowedManagedToolExecutableName,
  resolveManagedWhisperRuntime,
} from '@closure/media-research/research/managedTools';
import { resolveYtDlpProcessEnv } from '../main/research/media/publicVideoIngest';
import { resolveAsrProcessEnv } from '@closure/media-research/research/media/asrTranscribe';
import {
  createOwnedPosixProcess,
  describeMineruPosixPlatformSupport,
} from '../main/runtime/mineruOwnedPosixProcess';
import { supplyProductionMineruRuntimeResources } from '../main/model/mineruRuntimeProduction';
import { isAllowedMineruPrivatePath } from '../main/research/mineruLeaseProvider';
import { isMineruPathLinkFree } from '@closure/media-research/research/documentParserRuntime';
import { rmBestEffort } from './rmBestEffort';
const fsMock = vi.hoisted(() => ({ hideSystemApps: false }));
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  const hidden = (p: unknown) =>
    fsMock.hideSystemApps && (p === '/Applications' || String(p).startsWith('/Applications/'));
  return {
    ...actual,
    existsSync: (p: Parameters<typeof actual.existsSync>[0]) =>
      hidden(p) ? false : actual.existsSync(p),
  };
});
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getAppPath: vi.fn(() => os.tmpdir()),
    isPackaged: false,
  },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
function makeFakePosixChild(pid: number): {
  child: ChildProcess;
  stdout: EventEmitter;
  stderr: EventEmitter;
  markExited: (code?: number | null) => void;
} {
  const stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const proc = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout,
    stderr,
  });
  return {
    child: proc as unknown as ChildProcess,
    stdout,
    stderr,
    markExited(code = 0) {
      proc.exitCode = code;
      proc.emit('exit', code, null);
      proc.emit('close', code, null);
    },
  };
}
describe('macOS external browser takeover, Keychain suppression, managedTools & MinerU (darwin mocked)', () => {
  let tempRoot: string;
  beforeEach(() => {
    vi.clearAllMocks();
    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-macos-tools-'));
    _setChromiumLaunchDepsForTest(null);
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(tempRoot);
  });
  afterEach(() => {
    _setChromiumLaunchDepsForTest(null);
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(null);
    rmBestEffort(tempRoot);
  });

  describe('browser keychain suppression, Arc/Vivaldi, DevToolsActivePort & headed takeover', () => {
    it('adds --use-mock-keychain and --password-store=basic on darwin headed mode and keeps headless on linux', () => {
      const darwinArgs = buildPosixChromiumLaunchArgs({
        profileDir: '/tmp/prof',
        width: 1280,
        height: 800,
        platform: 'darwin',
      });
      for (const flag of MACOS_KEYCHAIN_SUPPRESSION_FLAGS) {
        expect(darwinArgs).toContain(flag);
      }
      expect(darwinArgs).not.toContain('--headless=new');
      expect(darwinArgs).toContain('--window-position=-32000,-32000');
      const linuxArgs = buildPosixChromiumLaunchArgs({
        profileDir: '/tmp/prof',
        width: 1280,
        height: 800,
        platform: 'linux',
      });
      expect(linuxArgs).toContain('--headless=new');
      expect(linuxArgs).not.toContain('--use-mock-keychain');
      expect(linuxArgs).not.toContain('--password-store=basic');
    });
    it('includes Arc and Vivaldi in macOS browser discovery and allowlist + brew install --cask guidance', () => {
      const bundles = MACOS_BROWSER_APP_SPECS.map((s) => s.bundle);
      expect(bundles).toContain('Arc.app');
      expect(bundles).toContain('Vivaldi.app');
      expect(
        isAllowedManagedToolExecutableName(
          'browser',
          '/Applications/Arc.app/Contents/MacOS/Arc',
          'darwin',
        ),
      ).toBe(true);
      expect(
        isAllowedManagedToolExecutableName(
          'browser',
          '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
          'darwin',
        ),
      ).toBe(true);
      const fakeHome = path.join(tempRoot, 'home');
      const arcBin = path.join(fakeHome, 'Applications', 'Arc.app', 'Contents', 'MacOS', 'Arc');
      mkdirSync(path.dirname(arcBin), { recursive: true });
      writeFileSync(arcBin, '#!/bin/sh\n');
      _setManagedToolsDepsForTest({
        platform: 'darwin',
        arch: 'arm64',
        homedir: fakeHome,
        env: { PATH: '' },
        systemFallbackDirs: [],
      });
      fsMock.hideSystemApps = true;
      const snap = (() => {
        try {
          return getManagedToolsSnapshotSync();
        } finally {
          fsMock.hideSystemApps = false;
        }
      })();
      expect(snap.tools.browser.state).toBe('ready');
      expect(snap.tools.browser.executablePath).toBe(arcBin);
      expect(snap.tools.browser.label).toBe('Arc');
      expect(snap.tools.browser.installCommand).toBe('brew install --cask google-chrome');
      expect(snap.tools.ffmpeg.installCommand).toBe('brew install ffmpeg');
    });
    it('connects via DevToolsActivePort fallback, adopts SystemInfo PIDs via POSIX ps, supports show/hide takeover & reaps child group', async () => {
      const profileDir = path.join(tempRoot, 'browser-prof');
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(
        path.join(profileDir, 'DevToolsActivePort'),
        '9333\n/devtools/browser/abc-123\n',
        'utf8',
      );
      const parsedPort = await readDevToolsActivePort(profileDir);
      expect(parsedPort).toEqual({
        port: 9333,
        wsPath: '/devtools/browser/abc-123',
        endpointUrl: 'ws://127.0.0.1:9333/devtools/browser/abc-123',
      });
      const launcherPid = 55101;
      const adoptedRootPid = 55102;
      const fake = makeFakePosixChild(launcherPid);
      const alivePids = new Set<number>([launcherPid, adoptedRootPid]);
      const spawnedArgs: string[][] = [];
      const killCalls: Array<{ pid: number; sig: NodeJS.Signals | number | undefined }> = [];
      const rootCdpCalls: Array<{ method: string; params: unknown }> = [];
      const fakePage = { isClosed: () => false } as unknown as Page;
      const pageSession = {
        send: vi.fn(async (method: string) => {
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-1' } };
          return {};
        }),
      } as unknown as CDPSession;
      const rootSession = {
        send: vi.fn(async (method: string, params?: unknown) => {
          rootCdpCalls.push({ method, params });
          if (method === 'SystemInfo.getProcessInfo') {
            return {
              processInfo: [
                { type: 'browser', id: adoptedRootPid },
                { type: 'renderer', id: 55103 },
              ],
            };
          }
          if (method === 'Browser.getWindowForTarget') {
            return { windowId: 7, bounds: { windowState: 'normal' } };
          }
          return {};
        }),
      } as unknown as CDPSession;
      const fakeContext = {
        setDefaultTimeout: vi.fn(),
        setDefaultNavigationTimeout: vi.fn(),
        waitForEvent: vi.fn(async () => fakePage),
        newCDPSession: vi.fn(async () => pageSession),
      } as unknown as BrowserContext;
      const fakeBrowser = {
        isConnected: () => true,
        newBrowserCDPSession: vi.fn(async () => rootSession),
        contexts: () => [fakeContext],
        close: vi.fn(async () => undefined),
      } as unknown as Browser;
      const connectOverCDP = vi.fn(async () => fakeBrowser);
      const execPs = vi.fn(async (file: string, args: readonly string[]) => {
        expect(file).toBe('/bin/ps');
        expect(args).toContain('-p');
        return {
          stdout: `  ${adoptedRootPid} S+ Google Chrome\n  55103 Z+ Google Chrome Helper\n`,
          stderr: '',
        };
      });
      _setChromiumLaunchDepsForTest({
        platform: 'darwin',
        spawn: vi.fn((_exe: string, args: readonly string[], opts: Record<string, unknown>) => {
          expect(opts.detached).toBe(true);
          spawnedArgs.push([...args]);
          return fake.child;
        }) as unknown as typeof import('node:child_process').spawn,
        kill: vi.fn((pid: number, sig?: NodeJS.Signals | number) => {
          killCalls.push({ pid, sig });
          if (sig === 0) {
            if (!alivePids.has(pid)) {
              const err = new Error('ESRCH') as NodeJS.ErrnoException;
              err.code = 'ESRCH';
              throw err;
            }
            return true;
          }
          const absPid = Math.abs(pid);
          alivePids.delete(absPid);
          if (absPid === launcherPid) fake.markExited(0);
          return true;
        }),
        execFileAsyncFn: execPs,
        connectOverCDP,
        posixKillGraceMs: 200,
        posixForceKillMs: 200,
        posixLaunchDeadlineMs: 2000,
      });
      const owned = await launchOwnedChromium({
        backend: 'chrome',
        executablePath: '/Applications/Arc.app/Contents/MacOS/Arc',
        profileDir,
        width: 1280,
        height: 800,
        signal: new AbortController().signal,
      });
      expect(spawnedArgs[0]).toContain('--use-mock-keychain');
      expect(spawnedArgs[0]).toContain('--password-store=basic');
      expect(spawnedArgs[0]).not.toContain('--headless=new');
      expect(connectOverCDP).toHaveBeenCalledWith('ws://127.0.0.1:9333/devtools/browser/abc-123', {
        timeout: 15000,
      });
      expect(execPs).toHaveBeenCalledTimes(1);
      expect(activeChildGroups.list().some((e) => e.pid === launcherPid)).toBe(true);
      expect(activeChildGroups.list().some((e) => e.pid === adoptedRootPid)).toBe(true);
      const page = await owned.createPage();
      await owned.show(page);
      expect(rootCdpCalls.some((c) => c.method === 'Target.activateTarget')).toBe(true);
      expect(
        rootCdpCalls.some(
          (c) =>
            c.method === 'Browser.setWindowBounds' &&
            JSON.stringify(c.params).includes('"left":80'),
        ),
      ).toBe(true);
      await owned.hide(page);
      expect(
        rootCdpCalls.some(
          (c) =>
            c.method === 'Browser.setWindowBounds' &&
            JSON.stringify(c.params).includes('"left":-32000'),
        ),
      ).toBe(true);
      await owned.close();
      expect(killCalls.some((c) => c.pid === -launcherPid && c.sig === 'SIGTERM')).toBe(true);
      expect(
        activeChildGroups.list().some((e) => e.pid === launcherPid || e.pid === adoptedRootPid),
      ).toBe(false);
    });
    it('parses BSD ps output and filters out zombie processes', async () => {
      const parsed = parsePosixPsOutput('  101 S+ Arc\n  102 Z+ Arc Helper\n');
      expect(parsed).toEqual([
        { pid: 101, stat: 'S+', comm: 'Arc' },
        { pid: 102, stat: 'Z+', comm: 'Arc Helper' },
      ]);
      const execFileAsyncFn = vi.fn(async () => ({
        stdout: '  101 S+ Arc\n  102 Z+ Arc Helper\n',
        stderr: '',
      }));
      expect(await probePosixProcessIds([101, 102], { execFileAsyncFn })).toEqual([101]);
      expect(await probePosixProcessAlive(101, { execFileAsyncFn })).toBe(true);
      expect(await probePosixProcessAlive(102, { execFileAsyncFn })).toBe(false);
    });
    it('keeps polling DevToolsActivePort when darwin launcher exits cleanly (code 0) for relaunch, while rejecting non-zero exit', async () => {
      const profileDir = path.join(tempRoot, 'relaunch-prof');
      mkdirSync(profileDir, { recursive: true });
      const launcherPid = 56201;
      const relaunchedPid = 56202;
      const fake = makeFakePosixChild(launcherPid);
      let relaunchedAlive = true;
      const proc = spawnOwnedMacosBrowser(
        '/Applications/Arc.app/Contents/MacOS/Arc',
        ['--use-mock-keychain'],
        {
          platform: 'darwin',
          cleanExitGraceMs: 1_500,
          spawn: vi.fn(() => fake.child) as unknown as typeof import('node:child_process').spawn,
          execFileAsyncFn: vi.fn(async () => ({
            stdout: `  ${relaunchedPid} S+ Arc\n`,
            stderr: '',
          })),
          killFn: (pid, sig) => {
            if (sig === 0) {
              if (Math.abs(pid) === relaunchedPid && relaunchedAlive) return true;
              const err = new Error('ESRCH') as NodeJS.ErrnoException;
              err.code = 'ESRCH';
              throw err;
            }
            if (Math.abs(pid) === relaunchedPid) relaunchedAlive = false;
            return true;
          },
        },
      );

      expect(activeChildGroups.list().some((e) => e.pid === launcherPid)).toBe(true);
      // Launcher exits cleanly (code 0) immediately while relaunched browser writes DevToolsActivePort 120ms later.
      fake.markExited(0);
      expect(activeChildGroups.list().some((e) => e.pid === launcherPid)).toBe(false);
      setTimeout(() => {
        writeFileSync(
          path.join(profileDir, 'DevToolsActivePort'),
          '9444\n/devtools/browser/relaunch-1\n',
          'utf8',
        );
      }, 120);

      const endpoint = await proc.waitForCdpEndpoint(
        profileDir,
        2_000,
        new AbortController().signal,
      );
      expect(endpoint).toBe('ws://127.0.0.1:9444/devtools/browser/relaunch-1');

      await proc.attach(relaunchedPid, [relaunchedPid]);
      expect(activeChildGroups.list().some((e) => e.pid === relaunchedPid)).toBe(true);
      await proc.close();
      expect(activeChildGroups.list().some((e) => e.pid === relaunchedPid)).toBe(false);

      // Non-zero exit code still rejects immediately without waiting for deadline.
      const failPid = 56209;
      const failFake = makeFakePosixChild(failPid);
      const failProc = spawnOwnedMacosBrowser('/Applications/Arc.app/Contents/MacOS/Arc', [], {
        platform: 'darwin',
        cleanExitGraceMs: 1_500,
        spawn: vi.fn(() => failFake.child) as unknown as typeof import('node:child_process').spawn,
      });
      queueMicrotask(() => failFake.markExited(1));
      await expect(
        failProc.waitForCdpEndpoint(
          path.join(tempRoot, 'empty-prof'),
          2_000,
          new AbortController().signal,
        ),
      ).rejects.toThrow(/exited before CDP \(1\)/);
      await failProc.close();
    });
  });

  describe('managedTools yt-dlp 10s timeout, Homebrew whisper models, quarantine & media proxy env', () => {
    it('gives yt-dlp_macos a 10s cold-start probe timeout and detects Homebrew/user whisper models', () => {
      expect(resolveManagedToolProbeTimeoutMs('/Users/a/managed/yt-dlp/yt-dlp', 'darwin')).toBe(
        MACOS_YTDLP_PROBE_TIMEOUT_MS,
      );
      expect(resolveManagedToolProbeTimeoutMs('/Users/a/yt-dlp_macos', 'darwin')).toBe(10_000);
      expect(resolveManagedToolProbeTimeoutMs('/opt/homebrew/bin/ffmpeg', 'darwin')).toBe(
        DEFAULT_MANAGED_TOOL_PROBE_TIMEOUT_MS,
      );
      expect(resolveManagedToolProbeTimeoutMs('C:\\tools\\yt-dlp.exe', 'win32')).toBe(
        DEFAULT_MANAGED_TOOL_PROBE_TIMEOUT_MS,
      );

      const dirs = getMacosWhisperModelDirs('/Users/alice', 'darwin');
      expect(dirs).toContain('/opt/homebrew/share/whisper-cpp');
      expect(dirs).toContain('/usr/local/share/whisper-cpp');
      expect(dirs).toContain('/Users/alice/.cache/whisper');
      expect(getMacosWhisperModelDirs('/home/alice', 'linux')).toEqual([]);

      const fakeHome = path.join(tempRoot, 'mac-home');
      const whisperBinDir = path.join(tempRoot, 'brew-bin');
      const whisperExe = path.join(whisperBinDir, 'whisper-cli');
      const userModelDir = path.join(fakeHome, '.cache', 'whisper');
      const userModel = path.join(userModelDir, 'ggml-base.bin');
      mkdirSync(whisperBinDir, { recursive: true });
      mkdirSync(userModelDir, { recursive: true });
      writeFileSync(whisperExe, '#!/bin/sh\n');
      writeFileSync(userModel, Buffer.from('ggml-model-bytes'));

      _setManagedToolsDepsForTest({
        platform: 'darwin',
        arch: 'arm64',
        homedir: fakeHome,
        env: { PATH: whisperBinDir },
        systemFallbackDirs: [],
      });
      const resolved = resolveManagedWhisperRuntime();
      expect(resolved.executable).toBe(whisperExe);
      expect(resolved.modelPath).toBe(userModel);
    });

    it('ignores macOS AppleDouble ._*.bin junk files when scanning whisper model directories', () => {
      const fakeHome = path.join(tempRoot, 'mac-junk-home');
      const whisperBinDir = path.join(tempRoot, 'mac-junk-bin');
      const whisperExe = path.join(whisperBinDir, 'whisper-cli');
      const userModelDir = path.join(fakeHome, '.cache', 'whisper');
      const appleDoubleJunk = path.join(userModelDir, '._ggml-base.bin');
      mkdirSync(whisperBinDir, { recursive: true });
      mkdirSync(userModelDir, { recursive: true });
      writeFileSync(whisperExe, '#!/bin/sh\n');
      writeFileSync(appleDoubleJunk, Buffer.from('appledouble-resource-fork'));

      _setManagedToolsDepsForTest({
        platform: 'darwin',
        arch: 'arm64',
        homedir: fakeHome,
        env: { PATH: whisperBinDir },
        systemFallbackDirs: [],
      });
      expect(resolveManagedWhisperRuntime().modelPath).toBeUndefined();

      const realModel = path.join(userModelDir, 'ggml-small.bin');
      writeFileSync(realModel, Buffer.from('real-ggml-weights'));
      expect(resolveManagedWhisperRuntime().modelPath).toBe(realModel);
    });

    it('detects com.apple.quarantine xattr and emits safe xattr -dr guidance without elevating', async () => {
      const target = "/Users/alice/Closure's Tools/yt-dlp";
      const { command, guidance } = formatMacosQuarantineGuidance(target, 'yt-dlp');
      expect(command).toBe(
        `xattr -dr ${MACOS_QUARANTINE_ATTR} '/Users/alice/Closure'\\''s Tools/yt-dlp'`,
      );
      expect(guidance).toContain('xattr -dr com.apple.quarantine');
      expect(guidance).not.toContain('sudo');

      const execFileAsyncFn = vi.fn(async (file: string, args: readonly string[]) => {
        expect(file).toBe('/usr/bin/xattr');
        expect(args).toEqual(['-p', 'com.apple.quarantine', target]);
        return { stdout: '0083;65a1b2c3;Chrome;UUID\n', stderr: '' };
      });
      const inspected = await inspectMacosQuarantineAsync(target, {
        platform: 'darwin',
        execFileAsyncFn,
      });
      expect(inspected.quarantined).toBe(true);
      expect((inspected as { command?: string }).command).toBe(command);

      const augmented = await augmentMacosExecutionErrorWithQuarantine(
        target,
        new Error('spawn EACCES'),
        'yt-dlp',
        { platform: 'darwin', execFileFn: execFileAsyncFn },
      );
      expect(augmented.message).toContain('macos-quarantine-blocked');
      expect(augmented.message).toContain('xattr -dr com.apple.quarantine');

      const winCheck = await inspectMacosQuarantineAsync(target, {
        platform: 'win32',
        execFileAsyncFn,
      });
      expect(winCheck.quarantined).toBe(false);
    });

    it('propagates macOS system proxy into yt-dlp and ASR subprocess environments without overriding explicit env', async () => {
      const scutilMock = vi.fn(async () => ({
        stdout: [
          '<dictionary> {',
          '  HTTPEnable : 1',
          '  HTTPProxy : 127.0.0.1',
          '  HTTPPort : 7890',
          '  HTTPSEnable : 1',
          '  HTTPSProxy : 127.0.0.1',
          '  HTTPSPort : 7890',
          '  ExceptionsList : <array> {',
          '    0 : localhost',
          '  }',
          '}',
        ].join('\n'),
        stderr: '',
      }));

      const ytEnv = await resolveYtDlpProcessEnv(
        'https://example.com/watch?v=1',
        { PATH: '/usr/bin:/bin', HOME: '/Users/alice' },
        {
          platform: 'darwin',
          bypassCache: true,
          resolveSessionProxy: async () => undefined,
          execFileFn: scutilMock,
        },
      );
      expect(ytEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
      expect(ytEnv.HTTP_PROXY).toBe('http://127.0.0.1:7890');
      expect(ytEnv.NO_PROXY).toBe('localhost');

      const asrScutilEnv = await resolveAsrProcessEnv(
        { PATH: '/usr/bin:/bin', HOME: '/Users/alice' },
        {
          platform: 'darwin',
          bypassCache: true,
          resolveSessionProxy: async () => undefined,
          execFileFn: scutilMock,
        },
      );
      expect(asrScutilEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
      expect(asrScutilEnv.HTTP_PROXY).toBe('http://127.0.0.1:7890');

      const asrExplicitEnv = await resolveAsrProcessEnv(
        { PATH: '/usr/bin:/bin', HOME: '/Users/alice', HTTPS_PROXY: 'http://10.0.0.2:8080' },
        {
          platform: 'darwin',
          bypassCache: true,
          resolveSessionProxy: async () => undefined,
          execFileFn: scutilMock,
        },
      );
      expect(asrExplicitEnv.HTTPS_PROXY).toBe('http://10.0.0.2:8080');
      expect(asrExplicitEnv.HTTP_PROXY).toBe('http://10.0.0.2:8080');
    });
  });

  describe('MinerU POSIX carrier skeleton, honest uncalibrated darwin status & /private/var symlink fix', () => {
    it('manages detached POSIX process group lifecycle and tracks activeChildGroups cleanly', async () => {
      const pid = 61234;
      const fake = makeFakePosixChild(pid);
      let alive = true;
      const terminateTreeFn = vi.fn(async (targetPid: number) => {
        expect(targetPid).toBe(pid);
        alive = false;
        fake.markExited(0);
      });

      const owned = createOwnedPosixProcess({
        cwd: '/tmp/mineru-state',
        environment: { TEMP: '/tmp/mineru-state/temp' },
        platform: 'darwin',
        spawnFn: vi.fn((exe: string, args: readonly string[], opts: Record<string, unknown>) => {
          expect(exe).toBe('/opt/mineru/bin/mineru-api');
          expect(args).toEqual(['--port', '47081']);
          expect(opts.detached).toBe(true);
          expect(opts.shell).toBe(false);
          expect((opts.env as Record<string, string>).TMPDIR).toBe('/tmp/mineru-state/temp');
          return fake.child;
        }) as unknown as typeof import('node:child_process').spawn,
        killFn: (_p, sig) => {
          if (sig === 0 && !alive) {
            const err = new Error('ESRCH') as NodeJS.ErrnoException;
            err.code = 'ESRCH';
            throw err;
          }
          return true;
        },
        terminateTreeFn,
      });

      await owned.ready;
      await owned.start({
        executable: '/opt/mineru/bin/mineru-api',
        args: ['--port', '47081'],
        cwd: '/tmp/mineru-state',
        environment: { MINERU_TELEMETRY_DISABLED: '1' },
      });
      expect(owned.isRunning()).toBe(true);
      expect(
        activeChildGroups.list().some((e) => e.pid === pid && e.label === 'mineru-owned-posix'),
      ).toBe(true);

      await owned.stop();
      expect(terminateTreeFn).toHaveBeenCalledWith(pid);
      expect(await owned.join(1000)).toEqual({ empty: true });
      await owned.close();
      expect(activeChildGroups.list().some((e) => e.pid === pid)).toBe(false);
    });

    it('reports darwin MinerU production runtime honestly with checksumCalibrated: false and online guidance', async () => {
      const desc = describeMineruPosixPlatformSupport('darwin', 'arm64');
      expect(desc.supported).toBe(false);
      expect(desc.platformUnsupported).toBe(true);
      expect(desc.checksumCalibrated).toBe(false);
      expect(desc.expectedSha256).toBeNull();
      expect(desc.guidance).toContain('在线 MinerU API');

      const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
      try {
        const supplied = await supplyProductionMineruRuntimeResources();
        expect(supplied.supplied).toBe(false);
        if (!supplied.supplied) {
          expect(supplied.reason).toBe('unsupported-target');
          expect(supplied.platformUnsupported).toBe(true);
          expect(supplied.checksumCalibrated).toBe(false);
          expect(supplied.guidance).toContain('Apple Vision');
        }
      } finally {
        if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
      }
    });

    it('allows macOS /var -> /private/var and /tmp -> /private/tmp aliases while rejecting arbitrary symlinks', async () => {
      const notSymlink = () => ({ isSymbolicLink: () => false });

      expect(
        isAllowedMineruPrivatePath('/var/folders/ab/cdef/T/mineru-state', {
          platform: 'darwin',
          lstatSyncFn: notSymlink,
          realpathSyncFn: () => '/private/var/folders/ab/cdef/T/mineru-state',
        }),
      ).toBe(true);

      expect(
        isAllowedMineruPrivatePath('/var/folders/ab/cdef/T/evil-link', {
          platform: 'darwin',
          lstatSyncFn: notSymlink,
          realpathSyncFn: () => '/private/var/folders/ab/cdef/T/other-target',
        }),
      ).toBe(false);

      expect(
        isAllowedMineruPrivatePath('/var/folders/ab/cdef/T/mineru-state', {
          platform: 'linux',
          lstatSyncFn: notSymlink,
          realpathSyncFn: () => '/private/var/folders/ab/cdef/T/mineru-state',
        }),
      ).toBe(false);

      expect(
        await isMineruPathLinkFree('/var/folders/ab/cdef/T/mineru-run', {
          platform: 'darwin',
          realpathFn: async () => '/private/var/folders/ab/cdef/T/mineru-run',
        }),
      ).toBe(true);

      expect(
        await isMineruPathLinkFree('/tmp/mineru-run', {
          platform: 'darwin',
          realpathFn: async () => '/private/tmp/mineru-run',
        }),
      ).toBe(true);

      expect(
        await isMineruPathLinkFree('/Users/alice/symlinked/mineru', {
          platform: 'darwin',
          realpathFn: async () => '/Users/alice/real/mineru',
        }),
      ).toBe(false);

      // Case-sensitive APFS volume: Dir -> dir symlink MUST be rejected (not folded equal).
      const caseSensitiveApfsDeps = {
        platform: 'darwin' as const,
        lstatSync: (p: string) => {
          if (
            p === '/Volumes/CaseSensitive/Dir' ||
            p === '/Volumes/CaseSensitive/dir' ||
            p === '/Volumes/CaseSensitive'
          ) {
            return {
              dev: 9991,
              ino: p.endsWith('Dir') ? 10 : p.endsWith('dir') ? 20 : 1,
              isDirectory: () => true,
              isSymbolicLink: () => false,
            };
          }
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
        readdirSync: () => ['Dir', 'dir'],
      };
      expect(
        isAllowedMineruPrivatePath('/Volumes/CaseSensitive/Dir', {
          platform: 'darwin',
          lstatSyncFn: notSymlink,
          realpathSyncFn: () => '/Volumes/CaseSensitive/dir',
          caseSensitivityDeps: caseSensitiveApfsDeps,
        }),
      ).toBe(false);
      expect(
        await isMineruPathLinkFree('/Volumes/CaseSensitive/Dir', {
          platform: 'darwin',
          realpathFn: async () => '/Volumes/CaseSensitive/dir',
          caseSensitivityDeps: caseSensitiveApfsDeps,
        }),
      ).toBe(false);
    });
  });
});
