import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeLinuxCreationIso,
  isLinuxProcfsAvailable,
  parseLinuxProcBootTime,
  parseLinuxProcCmdline,
  parseLinuxProcStat,
  readLinuxProcessIdentity,
  resetLinuxProcBootTimeCacheForTest,
  snapshotLinuxProcesses,
} from '@closure/pi-runtime-host/mcp/linuxProcTree';
import {
  _setProcTreeDepsForTest,
  getProcessIdentity,
  isPidAliveWithIdentity,
  killProcessTree,
  snapshotProcesses,
} from '@closure/pi-runtime-host/mcp/procTree';
import { resolveLinuxStdioEnv } from '@closure/pi-runtime-host/mcp/owner';

const tempDirs: string[] = [];

afterEach(async () => {
  _setProcTreeDepsForTest(null);
  resetLinuxProcBootTimeCacheForTest();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function buildProcStatLine(pid: number, comm: string, ppid: number, startTicks: number): string {
  // Fields 3..21 (19 fields) followed by field 22 (starttime).
  const fields = [
    'S',
    String(ppid),
    String(pid), // pgrp
    String(pid), // session
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '20',
    '0',
    '1',
    '0',
    String(startTicks),
    '100000',
    '500',
  ];
  return `${pid} (${comm}) ${fields.join(' ')}\n`;
}

async function writeFakeProcEntry(
  procRoot: string,
  entry: { pid: number; comm: string; ppid: number; startTicks: number; argv: readonly string[] },
): Promise<void> {
  const dir = path.join(procRoot, String(entry.pid));
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'stat'),
    buildProcStatLine(entry.pid, entry.comm, entry.ppid, entry.startTicks),
    'utf8',
  );
  const cmdline = entry.argv.length > 0 ? `${entry.argv.join('\0')}\0` : '';
  await writeFile(path.join(dir, 'cmdline'), cmdline, 'utf8');
}

describe('mcp/linuxProcTree (/proc direct parser & zero-ps snapshot)', () => {
  it('parses /proc/stat btime and /proc/<pid>/stat with spaces & parentheses in comm', () => {
    expect(parseLinuxProcBootTime('cpu 1 2 3\nbtime 1760000000\nprocesses 123\n')).toBe(1760000000);
    expect(parseLinuxProcBootTime('cpu 1 2 3\n')).toBeUndefined();

    const parsed = parseLinuxProcStat(buildProcStatLine(4321, 'Web Content (1)', 1000, 123456));
    expect(parsed).toEqual({
      pid: 4321,
      comm: 'Web Content (1)',
      parentPid: 1000,
      startTicks: 123456n,
    });

    const iso = computeLinuxCreationIso(1760000000, 123456n, 100);
    expect(iso).toBe(new Date(1760000000 * 1000 + 1234560).toISOString());
    expect(computeLinuxCreationIso(undefined, 123456n, 100)).toBe('linux-ticks:123456');
  });

  it('parses NUL-delimited /proc/<pid>/cmdline with zero 80-column truncation', () => {
    const longArg = `/home/developer/.nvm/versions/node/v22.14.0/lib/node_modules/@modelcontextprotocol/server-everything/${'deep-nested-segment/'.repeat(6)}index.js`;
    const marker = '--closure-mcp-owner=tok-very-long-marker-past-column-250';
    const buf = Buffer.from(
      ['/home/developer/.nvm/versions/node/v22.14.0/bin/node', longArg, marker, ''].join('\0'),
    );
    const parsed = parseLinuxProcCmdline(buf);
    expect(parsed.executableName).toBe('node');
    expect(parsed.commandLine).toContain(marker);
    expect(parsed.commandLine!.length).toBeGreaterThan(220);

    // Kernel thread with empty cmdline.
    expect(parseLinuxProcCmdline(Buffer.alloc(0))).toEqual({
      commandLine: null,
      executableName: '',
    });
  });

  it('snapshots fake /proc without invoking ps and enforces PID reuse & marker guards in killProcessTree', async () => {
    const fakeProc = await mkdtemp(path.join(os.tmpdir(), 'closure-fake-proc-'));
    tempDirs.push(fakeProc);
    const btime = 1760000000;
    await writeFile(path.join(fakeProc, 'stat'), `cpu 0 0 0\nbtime ${btime}\n`, 'utf8');
    await mkdir(path.join(fakeProc, 'self')); // Non-numeric dir must be ignored.

    const marker = '--closure-mcp-owner=linux-proc-tok-999';
    const veryLongScript = `/opt/projects/${'segment/'.repeat(18)}mcp-server.mjs`;
    await writeFakeProcEntry(fakeProc, {
      pid: 1,
      comm: 'systemd',
      ppid: 0,
      startTicks: 10,
      argv: ['/sbin/init'],
    });
    await writeFakeProcEntry(fakeProc, {
      pid: 5000,
      comm: 'node (mcp)',
      ppid: 999,
      startTicks: 50000,
      argv: ['/usr/bin/node', veryLongScript, marker],
    });
    await writeFakeProcEntry(fakeProc, {
      pid: 5001,
      comm: 'python3',
      ppid: 5000,
      startTicks: 50100,
      argv: ['/usr/bin/python3', 'worker.py', '--flag', 'x'.repeat(120), marker],
    });

    const execSpy = vi.fn(async () => {
      throw new Error('ps MUST NOT be invoked on Linux when /proc is readable');
    });
    const signalsSent: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = [];

    _setProcTreeDepsForTest({
      platform: 'linux',
      linuxProcDeps: { procRoot: fakeProc, clkTck: 100 },
      execFileAsync: execSpy,
      posixTermWaitMs: 60,
      posixTermPollMs: 15,
      posixKillWaitMs: 10,
      kill: (pid, signal) => {
        signalsSent.push({ pid, signal });
        if (pid === 5000 && signal === 'SIGTERM') {
          // Simulate immediate PID 5000 reuse by an unrelated process with newer starttime.
          const recycledDir = path.join(fakeProc, '5000');
          mkdirSync(recycledDir, { recursive: true });
          writeFileSync(
            path.join(recycledDir, 'stat'),
            buildProcStatLine(5000, 'vim', 999, 99999),
            'utf8',
          );
          writeFileSync(path.join(recycledDir, 'cmdline'), '/usr/bin/vim\0draft.md\0', 'utf8');
        }
        if (pid === 5001 && signal === 'SIGKILL') {
          rmSync(path.join(fakeProc, '5001'), { recursive: true, force: true });
        }
        return true;
      },
    });

    const snap = await snapshotLinuxProcesses({ procRoot: fakeProc, clkTck: 100 });
    expect(snap).toHaveLength(3);
    const rootId = await readLinuxProcessIdentity(5000, { procRoot: fakeProc, clkTck: 100 });
    expect(rootId).toMatchObject({
      pid: 5000,
      parentPid: 999,
      name: 'node',
      creationIso: computeLinuxCreationIso(btime, 50000n, 100),
    });
    expect(rootId!.commandLine).toContain(marker);

    // Direct procTree APIs use /proc without ever invoking ps.
    expect(await getProcessIdentity(5000)).toEqual(rootId);
    expect(await snapshotProcesses()).toHaveLength(3);
    expect(
      (
        await isPidAliveWithIdentity(5000, {
          creationIso: rootId!.creationIso,
          commandLineMarker: marker,
        })
      ).alive,
    ).toBe(true);
    expect(
      (
        await isPidAliveWithIdentity(5000, {
          creationIso: computeLinuxCreationIso(btime, 50001n, 100),
          commandLineMarker: marker,
        })
      ).reason,
    ).toBe('pid-recycled-creation-time-mismatch');

    const result = await killProcessTree(5000, marker);
    expect(result).toEqual({
      targeted: [5000, 5001],
      confirmedGone: [5000, 5001],
      stillAlive: [],
    });
    expect(signalsSent).toEqual([
      { pid: 5001, signal: 'SIGTERM' },
      { pid: 5000, signal: 'SIGTERM' },
      { pid: 5001, signal: 'SIGKILL' },
    ]);
    expect(execSpy).not.toHaveBeenCalled();

    // Missing PID checks `/proc` availability in O(1) without scanning `/proc` or invoking `ps`.
    expect(await isLinuxProcfsAvailable({ procRoot: fakeProc })).toBe(true);
    expect(await isLinuxProcfsAvailable({ procRoot: path.join(fakeProc, 'missing-proc') })).toBe(
      false,
    );
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      // Execute-only directory blocks `readdir` (full scan) while `access(fakeProc/stat)` still succeeds in O(1).
      await chmod(fakeProc, 0o111);
      try {
        expect(await snapshotLinuxProcesses({ procRoot: fakeProc })).toBeNull();
        expect(await getProcessIdentity(999999)).toBeUndefined();
        expect(execSpy).not.toHaveBeenCalled();
      } finally {
        await chmod(fakeProc, 0o755);
      }
    } else {
      expect(await getProcessIdentity(999999)).toBeUndefined();
      expect(execSpy).not.toHaveBeenCalled();
    }

    // Unavailable `/proc` falls back directly to POSIX `ps` once.
    const psFallbackSpy = vi.fn(async () => ({
      stdout: ' 7777  1 Mon Nov 28 08:00:00 2026 /usr/bin/node server.js\n',
      stderr: '',
    }));
    _setProcTreeDepsForTest({
      platform: 'linux',
      linuxProcDeps: { procRoot: path.join(fakeProc, 'unmounted-proc') },
      execFileAsync: psFallbackSpy,
    });
    const fallbackId = await getProcessIdentity(7777);
    expect(fallbackId?.pid).toBe(7777);
    expect(psFallbackSpy).toHaveBeenCalledTimes(1);
  });

  it('resolveLinuxStdioEnv enriches PATH for bare commands while keeping config.env allowlist strict', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'closure-mcp-env-'));
    tempDirs.push(fakeHome);
    const localBin = path.join(fakeHome, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const fakeUvx = path.join(localBin, 'uvx');
    await writeFile(fakeUvx, '#!/bin/sh\necho ok\n', 'utf8');
    if (process.platform !== 'win32') await chmod(fakeUvx, 0o755);

    const env = resolveLinuxStdioEnv(
      'uvx',
      { MCP_CUSTOM_FLAG: '1' },
      { PATH: '/usr/bin', SECRET_HOST_TOKEN: 'must-not-leak' },
      fakeHome,
    );
    expect(env.MCP_CUSTOM_FLAG).toBe('1');
    expect('SECRET_HOST_TOKEN' in env).toBe(false);
    expect(env.PATH).toContain('/usr/bin');
    expect(env.PATH).toContain(localBin);
  });
});
