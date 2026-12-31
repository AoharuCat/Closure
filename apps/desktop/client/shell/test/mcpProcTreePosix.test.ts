import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _setProcTreeDepsForTest,
  getProcessIdentity,
  isPidAliveWithIdentity,
  isWindowHidden,
  killProcessTree,
  parsePosixPsOutput,
  snapshotProcesses,
} from '@closure/pi-runtime-host/mcp/procTree';
import {
  _setChromiumLaunchDepsForTest,
  launchOwnedChromium,
} from '@closure/media-research/research/browser/chromium';
import { resolveWindowsPowerShellExecutable } from '@closure/shell-core/platform/adapter/win32/browserProcess';

describe('mcp/procTree POSIX (darwin / linux) compatibility', () => {
  afterEach(() => {
    _setProcTreeDepsForTest(null);
    _setChromiumLaunchDepsForTest(null);
  });

  it('parses BSD/POSIX ps -axww -o pid= -o ppid= -o lstart= -o args= output and preserves commandLine markers', () => {
    const raw = [
      '    1     0 Sun Nov 15 08:00:00 2026 /sbin/launchd',
      ' 2048  1024 Sun Nov  5 09:12:34 2026 /opt/homebrew/bin/node /Users/dev/mcp-server.js --closure-mcp-owner=tok-1',
      ' 2049  2048 Sun Nov  5 09:12:35 2026 /opt/homebrew/bin/python3 worker.py --closure-mcp-owner=tok-1',
      '',
    ].join('\n');

    const parsed = parsePosixPsOutput(raw);
    expect(parsed).toHaveLength(3);
    expect(parsed[1]).toMatchObject({
      pid: 2048,
      parentPid: 1024,
      name: 'node',
      commandLine: '/opt/homebrew/bin/node /Users/dev/mcp-server.js --closure-mcp-owner=tok-1',
    });
    expect(parsed[1]?.creationIso).toBe(new Date('Sun Nov 5 09:12:34 2026').toISOString());
    expect(parsed[2]).toMatchObject({
      pid: 2049,
      parentPid: 2048,
      name: 'python3',
    });
  });

  it('never invokes powershell.exe or taskkill on darwin/linux and degrades safely if ps fails', async () => {
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    _setProcTreeDepsForTest({
      platform: 'darwin',
      execFileAsync: async (file, args) => {
        execCalls.push({ file, args });
        throw Object.assign(new Error('spawn ps ENOENT'), { code: 'ENOENT' });
      },
    });

    await expect(snapshotProcesses()).resolves.toEqual([]);
    await expect(getProcessIdentity(1234)).resolves.toBeUndefined();
    await expect(isWindowHidden(1234)).resolves.toBeUndefined();
    expect(execCalls.every((c) => c.file === 'ps')).toBe(true);
  });

  it('sweeps POSIX owned process tree with SIGTERM -> wait -> SIGKILL and enforces marker & PID recycle guards', async () => {
    const lstartRoot = 'Sun Nov 15 10:00:00 2026';
    const lstartChild = 'Sun Nov 15 10:00:01 2026';
    const marker = '--closure-mcp-owner=session-xyz';

    let rootAlive = true;
    let stubbornChildAlive = true;
    const signalsSent: Array<{ pid: number; signal: string | number | undefined }> = [];

    _setProcTreeDepsForTest({
      platform: 'darwin',
      posixTermWaitMs: 60,
      posixTermPollMs: 15,
      posixKillWaitMs: 10,
      execFileAsync: async (file, args) => {
        expect(file).toBe('ps');
        expect(args).toEqual([
          '-axww',
          '-o',
          'pid=',
          '-o',
          'ppid=',
          '-o',
          'lstart=',
          '-o',
          'args=',
        ]);
        const lines: string[] = ['   1    0 Sun Nov 15 08:00:00 2026 /sbin/init'];
        if (rootAlive) {
          lines.push(` 5000  999 ${lstartRoot} /usr/bin/node server.mjs ${marker}`);
        } else {
          // Simulate PID 5000 being recycled immediately by an unrelated process with newer lstart!
          lines.push(' 5000  999 Sun Nov 15 10:05:00 2026 /usr/bin/vim notes.md');
        }
        if (stubbornChildAlive) {
          lines.push(` 5001 5000 ${lstartChild} /usr/bin/node worker.mjs ${marker}`);
        }
        return { stdout: lines.join('\n'), stderr: '' };
      },
      kill: (pid, signal) => {
        signalsSent.push({ pid, signal });
        if (pid === 5000 && signal === 'SIGTERM') {
          rootAlive = false;
        }
        // PID 5001 ignores SIGTERM and only exits on SIGKILL
        if (pid === 5001 && signal === 'SIGKILL') {
          stubbornChildAlive = false;
        }
        return true;
      },
    });

    const idCheck = await isPidAliveWithIdentity(5000, {
      creationIso: new Date(lstartRoot).toISOString(),
      commandLineMarker: marker,
    });
    expect(idCheck.alive).toBe(true);

    const sweep = await killProcessTree(5000, marker);
    expect(sweep).toEqual({
      targeted: [5000, 5001],
      confirmedGone: [5000, 5001],
      stillAlive: [],
    });
    expect(signalsSent).toEqual([
      { pid: 5001, signal: 'SIGTERM' },
      { pid: 5000, signal: 'SIGTERM' },
      { pid: 5001, signal: 'SIGKILL' },
    ]);

    // Refuses to signal if a descendant lacks the ownership marker
    rootAlive = true;
    const killSpy = vi.fn(() => true);
    _setProcTreeDepsForTest({
      platform: 'darwin',
      execFileAsync: async () => ({
        stdout: [
          ` 6000  999 ${lstartRoot} /opt/homebrew/bin/node server.mjs ${marker}`,
          ` 6001 6000 ${lstartChild} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
        ].join('\n'),
        stderr: '',
      }),
      kill: killSpy,
    });

    const refused = await killProcessTree(6000, marker);
    expect(refused.refused).toBeDefined();
    expect(refused.targeted).toEqual([]);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('uses Linux /proc direct snapshot when available and falls back to ps -axww when /proc is unavailable', async () => {
    const execSpy = vi.fn(async (file: string, args: readonly string[]) => {
      expect(file).toBe('ps');
      expect(args).toEqual(['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'args=']);
      return {
        stdout:
          ' 7001  7000 Sun Nov 15 11:00:00 2026 /usr/bin/node fallback-mcp.mjs --closure-mcp-owner=lin-1\n',
        stderr: '',
      };
    });

    const fakeProcRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-fake-proc-'));
    try {
      mkdirSync(path.join(fakeProcRoot, '7000'), { recursive: true });
      writeFileSync(path.join(fakeProcRoot, 'stat'), 'btime 1700000000\n', 'utf8');
      writeFileSync(
        path.join(fakeProcRoot, '7000', 'stat'),
        '7000 (node) S 1 7000 7000 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0',
        'utf8',
      );
      writeFileSync(
        path.join(fakeProcRoot, '7000', 'cmdline'),
        '/usr/bin/node\0mcp-linux.mjs\0--closure-mcp-owner=lin-1\0',
        'utf8',
      );

      // 1. Direct Linux /proc path (does not invoke ps)
      _setProcTreeDepsForTest({
        platform: 'linux',
        execFileAsync: execSpy,
        linuxProcDeps: { procRoot: fakeProcRoot, clkTck: 100 },
      });
      const procSnapshot = await snapshotProcesses();
      expect(procSnapshot).toHaveLength(1);
      expect(procSnapshot[0]).toMatchObject({
        pid: 7000,
        parentPid: 1,
        name: 'node',
        commandLine: '/usr/bin/node mcp-linux.mjs --closure-mcp-owner=lin-1',
      });
      expect(execSpy).not.toHaveBeenCalled();

      // 2. Fallback to ps -axww when /proc is unavailable on Linux
      _setProcTreeDepsForTest({
        platform: 'linux',
        execFileAsync: execSpy,
        linuxProcDeps: { procRoot: path.join(fakeProcRoot, 'nonexistent-proc') },
      });
      const fallbackSnapshot = await snapshotProcesses();
      expect(fallbackSnapshot).toHaveLength(1);
      expect(fallbackSnapshot[0]).toMatchObject({ pid: 7001, parentPid: 7000, name: 'node' });
      expect(execSpy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(fakeProcRoot, { recursive: true, force: true });
    }
  });
});

describe('browser cross-platform launch & Windows PS5.1 executable resolution', () => {
  afterEach(() => {
    _setChromiumLaunchDepsForTest(null);
  });

  it('resolves Windows PowerShell 5.1 system binary instead of assuming pwsh.exe', () => {
    expect(resolveWindowsPowerShellExecutable({ SystemRoot: 'D:\\WinSys' })).toBe(
      path.join('D:\\WinSys', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    );
    expect(resolveWindowsPowerShellExecutable({})).toBe(
      path.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    );
  });

  it('launches POSIX experimental owned browser with --headless=new and cleans up process group (-pid) via SIGTERM -> SIGKILL', async () => {
    const fakeChild = new EventEmitter() as EventEmitter & {
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      stdout: PassThrough;
      stderr: PassThrough;
    };
    fakeChild.pid = 43210;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    fakeChild.stdout = new PassThrough();
    fakeChild.stderr = new PassThrough();

    let spawnedExe = '';
    let spawnedArgs: readonly string[] = [];
    let spawnedDetached = false;
    const groupSignals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

    const fakePageSession = {
      send: vi.fn(async (method: string) => {
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('PNG-BYTES').toString('base64') };
        }
        return {};
      }),
    };
    const fakePage = {
      evaluate: vi.fn(async () => ({ x: 0, y: 0 })),
    };
    let pageResolver: ((page: unknown) => void) | undefined;
    const fakeContext = {
      setDefaultTimeout: vi.fn(),
      setDefaultNavigationTimeout: vi.fn(),
      waitForEvent: vi.fn(
        () =>
          new Promise((resolve) => {
            pageResolver = resolve;
          }),
      ),
      newCDPSession: vi.fn(async () => fakePageSession),
    };
    const fakeRootSession = {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.createTarget') {
          pageResolver?.(fakePage);
          return { targetId: 't-1' };
        }
        return {};
      }),
    };
    const fakeBrowser = {
      isConnected: () => true,
      newBrowserCDPSession: vi.fn(async () => fakeRootSession),
      contexts: () => [fakeContext],
      close: vi.fn(async () => undefined),
    };

    let connectedEndpoint = '';

    _setChromiumLaunchDepsForTest({
      platform: 'linux',
      env: {},
      isAppArmorUsernsRestricted: () => false,
      posixKillGraceMs: 40,
      posixForceKillMs: 200,
      spawn: ((exe: string, args: readonly string[], opts: { detached?: boolean }) => {
        spawnedExe = exe;
        spawnedArgs = args;
        spawnedDetached = Boolean(opts?.detached);
        setTimeout(() => {
          fakeChild.stderr.write('DevTools listening ');
          fakeChild.stderr.write('on ws://127.0.0.1:59222/devtools/browser/posix-owned\n');
        }, 5);
        return fakeChild;
      }) as never,
      connectOverCDP: (async (endpointURL: string) => {
        connectedEndpoint = endpointURL;
        return fakeBrowser;
      }) as never,
      kill: (pid, signal) => {
        groupSignals.push({ pid, signal });
        // Ignore SIGTERM so escalation to SIGKILL on -43210 is exercised
        if (pid === -43210 && signal === 'SIGKILL') {
          fakeChild.signalCode = 'SIGKILL';
          setImmediate(() => fakeChild.emit('exit', null, 'SIGKILL'));
        }
        return true;
      },
    });

    const controller = new AbortController();
    const owned = await launchOwnedChromium({
      backend: 'chrome',
      executablePath: '/usr/bin/google-chrome',
      profileDir: '/tmp/closure-posix-browser-profile',
      signal: controller.signal,
      width: 1280,
      height: 800,
    });

    expect(spawnedExe).toBe('/usr/bin/google-chrome');
    expect(spawnedArgs[0]).toBe('--headless=new');
    expect(spawnedDetached).toBe(true);
    expect(connectedEndpoint).toBe('ws://127.0.0.1:59222/devtools/browser/posix-owned');

    const page = await owned.createPage();
    expect(page).toBe(fakePage);
    await expect(owned.hide(page)).resolves.toBeUndefined();
    await expect(owned.show(page)).rejects.toThrow(/headless browser on macOS\/Linux/i);
    const shot = await owned.capture(page);
    expect(shot.toString('utf8')).toBe('PNG-BYTES');

    await owned.close();
    expect(groupSignals).toEqual([
      { pid: -43210, signal: 'SIGTERM' },
      { pid: -43210, signal: 'SIGKILL' },
    ]);
  });
});
