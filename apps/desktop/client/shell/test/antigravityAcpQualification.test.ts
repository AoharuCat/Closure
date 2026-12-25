import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchAntigravityAcpOfficialLogin } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch';
import {
  clearAntigravityAcpProbeCache,
  isSupportedAntigravityAcpServerVersion,
  parseAgyAcpHelpFlags,
  parseAgyVersionOutput,
  probeAntigravityAcpCli,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpBinaryContract';
import {
  ACP_EPHEMERAL_MARKER_FILE,
  ACP_EPHEMERAL_SCHEMA,
  ACP_ISOLATED_AGENT_NAME,
  __resetAcpEphemeralSweepStateForTest,
  createAcpEphemeralWorkspace,
  disposeAllAcpEphemeralWorkspaces,
  sweepStaleAcpEphemeralWorkspaces,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpEphemeralIsolation';
import { buildStandardAcpArgs } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpLaunch';
import { qualifyInstalledAntigravityAcp } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQualification';
import { existingFile, knownLocations } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityCatalog';

const SAMPLE_ACP_HELP = `
Usage: agy.exe acp [flags]

Start the Agent Client Protocol (ACP) stdio server

Flags:
  --agent                           Agent for the ACP session
  --app-data-dir                    Path where application data is stored (default antigravity-cli)
  --disable-telemetry               If true, disable telemetry
  --gemini-dir                      Path where Gemini files are stored (default .gemini)
  --include-default-customizations  Include default customizations (default true)
  --log-file                        Override ACP log file path
  --login                           Log in with Google interactively, then exit (ACP terminal auth)
  --sandbox                         Run in a sandbox with terminal restrictions enabled
  --stdio                           Use stdio JSON-RPC transport (default)
`;

let root: string;
let executable: string;

beforeEach(async () => {
  clearAntigravityAcpProbeCache();
  __resetAcpEphemeralSweepStateForTest();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-qualification-')));
  executable = path.join(
    root,
    process.platform === 'win32' ? 'synthetic-agy.exe' : 'synthetic-agy',
  );
  await fs.writeFile(executable, 'SYNTHETIC_EXECUTABLE', { mode: 0o755 });
});

afterEach(async () => {
  await disposeAllAcpEphemeralWorkspaces();
  clearAntigravityAcpProbeCache();
  vi.restoreAllMocks();
  const canonical = await fs.realpath(root);
  if (canonical !== root || !path.basename(canonical).startsWith('closure-acp-qualification-')) {
    throw new Error('Owned qualification fixture boundary');
  }
  await fs.rm(canonical, { recursive: true, force: true });
});

describe('public CLI probing & qualification (zero pclntab / zero version lock)', () => {
  it('parses arbitrary future versions and normalizes public ACP flags', () => {
    expect(parseAgyVersionOutput('1.5.14\n')).toBe('1.5.14');
    expect(parseAgyVersionOutput('agy version v2.3.0-beta.1')).toBe('2.3.0-beta.1');
    expect(parseAgyVersionOutput('')).toBeUndefined();

    const flags = parseAgyAcpHelpFlags(SAMPLE_ACP_HELP);
    expect(flags.has('--stdio')).toBe(true);
    expect(flags.has('--gemini-dir')).toBe(true);
    expect(flags.has('--app-data-dir')).toBe(true);
    expect(flags.has('--include-default-customizations')).toBe(true);
    expect(flags.has('--disable-telemetry')).toBe(true);
    expect(flags.has('--log-file')).toBe(true);
    expect(flags.has('--sandbox')).toBe(true);
    expect(flags.has('--login')).toBe(true);

    expect(isSupportedAntigravityAcpServerVersion('1.5.14')).toBe(true);
    expect(isSupportedAntigravityAcpServerVersion('2.0.0')).toBe(true);
    expect(isSupportedAntigravityAcpServerVersion('')).toBe(false);
    expect(isSupportedAntigravityAcpServerVersion(undefined)).toBe(false);
  });

  it('qualifies any future version via public --version and acp --help without reading binary bytes', async () => {
    const readSpy = vi.spyOn(fs, 'readFile');
    const execFile = vi.fn(async (_exe: string, args: readonly string[]) => {
      if (args[0] === '--version') return { stdout: '2.9.0\n', stderr: '' };
      if (args[0] === 'acp' && args[1] === '--help') return { stdout: SAMPLE_ACP_HELP, stderr: '' };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const qualified = await qualifyInstalledAntigravityAcp(executable, undefined, { execFile });
    expect(qualified.toolIsolation).toBe('verified');
    expect(qualified.executableVersion).toBe('2.9.0');
    expect(qualified.cliCapabilities?.supportsSandbox).toBe(true);
    expect(qualified.cliCapabilities?.supportsLoginFlag).toBe(true);
    expect(readSpy).not.toHaveBeenCalled();

    const args = buildStandardAcpArgs(
      {
        geminiDir: path.join(root, 'ephemeral', 'gemini'),
        logFile: path.join(root, 'ephemeral', 'acp.log'),
      },
      qualified.cliCapabilities,
    );
    expect(args).toEqual([
      'acp',
      '--stdio',
      '--gemini-dir',
      path.join(root, 'ephemeral', 'gemini'),
      '--app-data-dir',
      'antigravity-cli',
      '--log-file',
      path.join(root, 'ephemeral', 'acp.log'),
      '--include-default-customizations=false',
      '--disable-telemetry',
      '--sandbox',
      '--agent',
      ACP_ISOLATED_AGENT_NAME,
    ]);
  });

  it('rejects non-ACP binaries cleanly as unverified', async () => {
    const execFile = vi.fn(async (_exe: string, args: readonly string[]) => {
      if (args[0] === '--version') return { stdout: '1.0.0\n', stderr: '' };
      throw new Error('unknown subcommand acp');
    });
    expect(await qualifyInstalledAntigravityAcp(executable, undefined, { execFile })).toEqual({
      toolIsolation: 'unverified',
    });
  });

  it('respects AbortSignal before probing', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(probeAntigravityAcpCli(executable, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('resolves known locations and filters non-exe files on Windows', async () => {
    expect(knownLocations('/home/user', 'linux', {})).toContain('/home/user/.local/bin/agy');
    if (process.platform === 'win32') {
      const cmdFile = path.join(root, 'agy.cmd');
      await fs.writeFile(cmdFile, '@echo off');
      expect(await existingFile(cmdFile, 'win32')).toBeUndefined();
      expect(await existingFile(executable, 'win32')).toBe(executable);
    }
  });
});

describe('ephemeral ACP isolation manager', () => {
  it('creates marked isolated workspace with unborn .git boundary and deletes cleanly on cleanup', async () => {
    const ephemeralRoot = path.join(root, 'agy-acp-ephemeral');
    const ws = await createAcpEphemeralWorkspace({ rootDir: ephemeralRoot, purpose: 'unit-test' });
    const marker = JSON.parse(await fs.readFile(ws.markerFile, 'utf8'));
    expect(marker).toMatchObject({
      schema: ACP_EPHEMERAL_SCHEMA,
      pid: process.pid,
      runId: ws.runId,
      purpose: 'unit-test',
    });
    expect(ws.agentName).toBe(ACP_ISOLATED_AGENT_NAME);
    expect(ws.agentFile).toBe(
      path.join(ws.geminiDir, 'config', 'agents', ACP_ISOLATED_AGENT_NAME, 'agent.md'),
    );
    const agentMd = await fs.readFile(ws.agentFile!, 'utf8');
    expect(agentMd).toContain(`name: ${ACP_ISOLATED_AGENT_NAME}`);
    expect(agentMd).toContain('tools: []');
    expect(await fs.readFile(path.join(ws.cwdDir, '.git', 'HEAD'), 'utf8')).toBe(
      'ref: refs/heads/closure-acp\n',
    );

    await ws.cleanup();
    expect(await fs.stat(ws.runDir).catch(() => undefined)).toBeUndefined();
  });

  it('sweeps dead-PID leftovers while strictly preserving live workspaces and unmarked directories', async () => {
    const ephemeralRoot = path.join(root, 'sweep-root');
    await fs.mkdir(ephemeralRoot, { recursive: true });

    // Dead PID marked directory -> MUST be swept.
    const deadDir = path.join(ephemeralRoot, 'run-dead-1');
    await fs.mkdir(deadDir, { recursive: true });
    await fs.writeFile(
      path.join(deadDir, ACP_EPHEMERAL_MARKER_FILE),
      JSON.stringify({
        schema: ACP_EPHEMERAL_SCHEMA,
        pid: 999999999,
        runId: 'run-dead-1',
        purpose: 'stale',
        createdAt: new Date().toISOString(),
      }),
    );

    // Live PID marked directory -> MUST be preserved.
    const liveDir = path.join(ephemeralRoot, 'run-live-1');
    await fs.mkdir(liveDir, { recursive: true });
    await fs.writeFile(
      path.join(liveDir, ACP_EPHEMERAL_MARKER_FILE),
      JSON.stringify({
        schema: ACP_EPHEMERAL_SCHEMA,
        pid: process.pid,
        runId: 'run-live-1',
        purpose: 'live',
        createdAt: new Date().toISOString(),
      }),
    );

    // Unmarked directory -> MUST NEVER be deleted.
    const unmarkedDir = path.join(ephemeralRoot, 'user-folder');
    await fs.mkdir(unmarkedDir, { recursive: true });
    await fs.writeFile(path.join(unmarkedDir, 'keep.txt'), 'preserve');

    const result = await sweepStaleAcpEphemeralWorkspaces(ephemeralRoot);
    expect(result.removed).toBe(1);
    expect(result.skipped).toBe(2);
    expect(await fs.stat(deadDir).catch(() => undefined)).toBeUndefined();
    expect(await fs.stat(liveDir).catch(() => undefined)).toBeDefined();
    expect(await fs.readFile(path.join(unmarkedDir, 'keep.txt'), 'utf8')).toBe('preserve');
  });

  it('refuses creating ephemeral workspaces inside user real ~/.gemini', async () => {
    const insideRealGemini = path.join(os.homedir(), '.gemini', 'closure-must-refuse');
    await expect(createAcpEphemeralWorkspace({ rootDir: insideRealGemini })).rejects.toThrow(
      'cli-acp-ephemeral-root-inside-user-gemini',
    );
  });

  it('rejects markers whose runId does not match directory basename and keeps failed cleanup retryable (P2-3)', async () => {
    const ephemeralRoot = path.join(root, 'p2-3-root');
    await fs.mkdir(ephemeralRoot, { recursive: true });

    // Mismatched runId in marker -> sweeper MUST NOT delete.
    const mismatched = path.join(ephemeralRoot, 'run-actual-name');
    await fs.mkdir(mismatched, { recursive: true });
    await fs.writeFile(
      path.join(mismatched, ACP_EPHEMERAL_MARKER_FILE),
      JSON.stringify({
        schema: ACP_EPHEMERAL_SCHEMA,
        pid: 999999999,
        runId: 'run-different-name',
        purpose: 'spoofed',
        createdAt: new Date().toISOString(),
      }),
    );
    const swept = await sweepStaleAcpEphemeralWorkspaces(ephemeralRoot);
    expect(swept.removed).toBe(0);
    expect(await fs.stat(mismatched).catch(() => undefined)).toBeDefined();

    // If cleanup fails once (e.g. non-transient EACCES/EIO), a subsequent cleanup() call MUST retry and succeed.
    const ws = await createAcpEphemeralWorkspace({
      rootDir: ephemeralRoot,
      purpose: 'retry-after-fail',
      skipStartupSweep: true,
    });
    const realRm = fs.rm.bind(fs);
    let failOnce = true;
    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (
        failOnce &&
        path.resolve(String(target)).toLowerCase() === path.resolve(ws.runDir).toLowerCase()
      ) {
        failOnce = false;
        throw Object.assign(new Error('non-transient failure'), { code: 'EIO' });
      }
      return realRm(target, options);
    });
    try {
      await ws.cleanup();
      // First cleanup failed -> directory still exists.
      expect(await fs.stat(ws.runDir).catch(() => undefined)).toBeDefined();
      // Second cleanup retries cleanly and removes it.
      await ws.cleanup();
      expect(await fs.stat(ws.runDir).catch(() => undefined)).toBeUndefined();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('emits probed --cli-log-file when --log-file is absent in buildStandardAcpArgs (P2-4)', () => {
    const args = buildStandardAcpArgs(
      { geminiDir: '/tmp/gemini', logFile: '/tmp/acp.log' },
      {
        executable: '/usr/local/bin/agy',
        version: '2.0.0',
        flags: new Set(['--stdio', '--gemini-dir', '--app-data-dir', '--cli-log-file']),
        supportsStdio: true,
        supportsGeminiDir: true,
        supportsAppDataDir: true,
        supportsIncludeDefaultCustomizations: false,
        supportsDisableTelemetry: false,
        supportsLogFile: true,
        logFileFlag: '--cli-log-file',
        supportsSandbox: false,
        supportsAgentFlag: false,
        supportsLoginFlag: false,
        supportsEagerMcpMeta: true,
        supportsSessionFork: true,
        upgradeRecommended: false,
      },
    );
    expect(args).toContain('--cli-log-file');
    expect(args).not.toContain('--log-file');
    expect(args).not.toContain('--agent');
  });

  it('launchAntigravityAcpOfficialLogin uses stdio ignore and cleans workspace on post-await abort (P1-2)', async () => {
    const ephemeralRoot = path.join(root, 'login-p1-2');
    const spawnCalls: Array<{ args: readonly string[]; opts: Record<string, unknown> }> = [];
    const controller = new AbortController();

    // Case 1: normal exit verifies stdio: 'ignore' and workspace cleanup
    const res = await launchAntigravityAcpOfficialLogin('/fake/agy', controller.signal, {
      probe: async () => ({
        executable: '/fake/agy',
        version: '1.5.14',
        flags: new Set([
          '--stdio',
          '--login',
          '--gemini-dir',
          '--app-data-dir',
          '--disable-telemetry',
        ]),
        supportsStdio: true,
        supportsGeminiDir: true,
        supportsAppDataDir: true,
        supportsIncludeDefaultCustomizations: false,
        supportsDisableTelemetry: true,
        supportsLogFile: false,
        supportsSandbox: false,
        supportsAgentFlag: false,
        supportsLoginFlag: true,
        supportsEagerMcpMeta: false,
        supportsSessionFork: false,
        upgradeRecommended: true,
      }),
      createWorkspace: () =>
        createAcpEphemeralWorkspace({
          rootDir: ephemeralRoot,
          purpose: 'official-login',
          skipStartupSweep: true,
        }),
      resolveProxy: async () => ({}),
      spawnProcess: ((_cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
        spawnCalls.push({ args, opts });
        const child = new EventEmitter() as ChildProcess;
        queueMicrotask(() => child.emit('close', 0));
        return child;
      }) as typeof import('node:child_process').spawn,
    });
    expect(res.exitCode).toBe(0);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.opts.stdio).toBe('ignore');
    expect(await fs.readdir(ephemeralRoot)).toEqual([]);

    // Case 2: signal aborts during resolveProxy -> MUST NOT spawn and MUST clean ephemeral workspace
    const controller2 = new AbortController();
    let spawned2 = false;
    await expect(
      launchAntigravityAcpOfficialLogin('/fake/agy', controller2.signal, {
        probe: async () => ({
          executable: '/fake/agy',
          version: '1.5.14',
          flags: new Set(['--stdio', '--login']),
          supportsStdio: true,
          supportsGeminiDir: false,
          supportsAppDataDir: false,
          supportsIncludeDefaultCustomizations: false,
          supportsDisableTelemetry: false,
          supportsLogFile: false,
          supportsSandbox: false,
          supportsAgentFlag: false,
          supportsLoginFlag: true,
          supportsEagerMcpMeta: false,
          supportsSessionFork: false,
          upgradeRecommended: true,
        }),
        createWorkspace: () =>
          createAcpEphemeralWorkspace({
            rootDir: ephemeralRoot,
            purpose: 'official-login',
            skipStartupSweep: true,
          }),
        resolveProxy: async () => {
          controller2.abort(new DOMException('aborted during proxy resolve', 'AbortError'));
          return {};
        },
        spawnProcess: (() => {
          spawned2 = true;
          throw new Error('must-not-spawn');
        }) as unknown as typeof import('node:child_process').spawn,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(spawned2).toBe(false);
    expect(await fs.readdir(ephemeralRoot)).toEqual([]);

    // Case 3: signal aborts synchronously during spawn -> immediately invokes onAbort/kill without hanging
    const controller3 = new AbortController();
    let killed3 = false;
    await expect(
      launchAntigravityAcpOfficialLogin('/fake/agy', controller3.signal, {
        probe: async () => ({
          executable: '/fake/agy',
          version: '1.5.14',
          flags: new Set(['--stdio', '--login']),
          supportsStdio: true,
          supportsGeminiDir: false,
          supportsAppDataDir: false,
          supportsIncludeDefaultCustomizations: false,
          supportsDisableTelemetry: false,
          supportsLogFile: false,
          supportsSandbox: false,
          supportsAgentFlag: false,
          supportsLoginFlag: true,
          supportsEagerMcpMeta: false,
          supportsSessionFork: false,
          upgradeRecommended: true,
        }),
        createWorkspace: () =>
          createAcpEphemeralWorkspace({
            rootDir: ephemeralRoot,
            purpose: 'official-login',
            skipStartupSweep: true,
          }),
        resolveProxy: async () => ({}),
        spawnProcess: (() => {
          const child = new EventEmitter() as ChildProcess;
          child.kill = (() => {
            killed3 = true;
            queueMicrotask(() => child.emit('close', null));
            return true;
          }) as ChildProcess['kill'];
          controller3.abort(new DOMException('aborted during spawn', 'AbortError'));
          return child;
        }) as unknown as typeof import('node:child_process').spawn,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(killed3).toBe(true);
    expect(await fs.readdir(ephemeralRoot)).toEqual([]);
  });
});
