import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_POSIX_SANDBOX_STDOUT_LINE_BYTES,
  startAgyPosixSandboxProcess,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityPosixSandbox';
import type { AgyRestrictedPermit } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityRestrictedLaunch';

type FakeChildHandle = {
  proc: ChildProcess;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  emitClose(code: number | null, signal?: NodeJS.Signals | null): void;
};

function createFakeChild(pid = 42_420): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;

  const proc = Object.assign(emitter, {
    pid,
    stdin,
    stdout,
    stderr,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill: vi.fn((sig?: NodeJS.Signals | number) => {
      const resolved: NodeJS.Signals = typeof sig === 'string' ? sig : 'SIGTERM';
      signalCode = resolved;
      queueMicrotask(() => {
        if (exitCode === null) {
          exitCode = 1;
          emitter.emit('close', exitCode, signalCode);
        }
      });
      return true;
    }),
  }) as unknown as ChildProcess;

  return {
    proc,
    stdin,
    stdout,
    stderr,
    emitClose(code, sig = null) {
      if (exitCode === null && signalCode === null) {
        exitCode = code;
        signalCode = sig;
        stdout.end();
        stderr.end();
        emitter.emit('close', code, sig);
      }
    },
  };
}

describe('antigravityPosixSandbox', () => {
  let root: string;
  let home: string;
  let executablePath: string;
  let symlinkExecutable: string;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-posix-sandbox-test-')),
    );
    home = path.join(root, 'owned-home');
    await fs.mkdir(path.join(home, '.gemini'), { recursive: true });
    await fs.mkdir(path.join(home, 'temp'), { recursive: true });
    await fs.writeFile(
      path.join(home, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );
    executablePath = path.join(root, 'agy-real-binary');
    await fs.writeFile(executablePath, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    symlinkExecutable = path.join(root, 'agy-symlink');
    await fs.symlink(executablePath, symlinkExecutable);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const canonical = await fs.realpath(root);
    if (!path.basename(canonical).startsWith('closure-posix-sandbox-test-')) {
      throw new Error('Unexpected sandbox cleanup root');
    }
    await fs.rm(canonical, { recursive: true, force: true });
  });

  function basePermit(overrides: Partial<AgyRestrictedPermit> = {}): AgyRestrictedPermit {
    return {
      executable: symlinkExecutable,
      sourceDigest: 'a'.repeat(64),
      args: ['acp', '--gemini-dir', path.join(home, '.gemini')],
      cwd: home,
      home,
      environment: {
        HOME: home,
        USERPROFILE: home,
        TMPDIR: path.join(home, 'temp'),
        NO_COLOR: '1',
      },
      signal: new AbortController().signal,
      deadlineMs: Date.now() + 30_000,
      generation: true,
      assertCurrent: async () => {},
      ...overrides,
    };
  }

  it('tightens owned directories to 0700, resolves symlinked executable without copying, spawns detached, and rechecks assertCurrent on writeLine', async () => {
    const chmodSpy = vi.spyOn(fs, 'chmod');
    const copySpy = vi.spyOn(fs, 'copyFile');
    const fake = createFakeChild(51_001);
    const spawnCalls: Array<{
      file: string;
      args: readonly string[];
      options: Record<string, unknown>;
    }> = [];
    let currentChecks = 0;
    let failNextCheck = false;

    const launched = startAgyPosixSandboxProcess(
      basePermit({
        async assertCurrent() {
          currentChecks += 1;
          if (failNextCheck) throw new Error('cli-acp-executable-source-changed');
        },
      }),
      {
        spawn: ((file: string, args: readonly string[], options: Record<string, unknown>) => {
          spawnCalls.push({ file, args, options });
          return fake.proc;
        }) as typeof import('node:child_process').spawn,
        killProcessGroup: vi.fn(),
      },
    );

    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    // Must execute canonicalExecutable directly without copying (preserves macOS codesign).
    expect(spawnCalls[0]!.file).toBe(await fs.realpath(executablePath));
    expect(spawnCalls[0]!.options).toMatchObject({
      cwd: home,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(copySpy).not.toHaveBeenCalled();

    const chmodTargets = chmodSpy.mock.calls.map(([target, mode]) => [String(target), mode]);
    expect(chmodTargets).toEqual([
      [home, 0o700],
      [path.join(home, '.gemini'), 0o700],
      [path.join(home, 'temp'), 0o700],
    ]);

    const receivedLines: string[] = [];
    launched.child.onStdoutLine((line) => receivedLines.push(line));
    const stdinChunks: string[] = [];
    fake.stdin.on('data', (chunk: Buffer) => stdinChunks.push(chunk.toString('utf8')));

    const checksBeforeWrite = currentChecks;
    await launched.child.writeLine('{"jsonrpc":"2.0","id":1}');
    expect(currentChecks).toBeGreaterThan(checksBeforeWrite);
    expect(stdinChunks).toEqual(['{"jsonrpc":"2.0","id":1}\n']);

    fake.stdout.write('{"jsonrpc":"2.0","id":1,"result":{}}\r\n');
    await vi.waitFor(() => expect(receivedLines).toEqual(['{"jsonrpc":"2.0","id":1,"result":{}}']));

    // Subsequent writeLine must fail closed if assertCurrent fails.
    failNextCheck = true;
    await expect(launched.child.writeLine('{"jsonrpc":"2.0","id":2}')).rejects.toThrow(
      'cli-acp-executable-source-changed',
    );

    fake.emitClose(0);
    await expect(launched.closed).resolves.toBeUndefined();
    expect(launched.child.hasExited()).toBe(true);
  });

  it('reaps the entire detached process group via SIGTERM -> grace -> SIGKILL and resolves closed only after close', async () => {
    const fake = createFakeChild(62_345);
    const groupSignals: Array<[number, NodeJS.Signals]> = [];
    const launched = startAgyPosixSandboxProcess(basePermit(), {
      spawn: (() => fake.proc) as unknown as typeof import('node:child_process').spawn,
      killProcessGroup: (pgid, sig) => {
        groupSignals.push([pgid, sig]);
      },
      killGraceMs: 40,
    });

    await vi.waitFor(() => expect(fake.proc.listenerCount('close')).toBeGreaterThan(0));
    // Admit generation via first stdout line so normal kill tests post-release teardown too.
    fake.stdout.write('ready\n');
    await new Promise((r) => setTimeout(r, 10));

    let settled = false;
    void launched.closed.finally(() => {
      settled = true;
    });

    launched.child.kill();
    expect(groupSignals).toEqual([[62_345, 'SIGTERM']]);
    // Must escalate to SIGKILL after graceMs when process group has not exited yet.
    await vi.waitFor(
      () =>
        expect(groupSignals).toEqual([
          [62_345, 'SIGTERM'],
          [62_345, 'SIGKILL'],
        ]),
      { timeout: 2_000 },
    );
    expect(settled).toBe(false);

    fake.emitClose(null, 'SIGKILL');
    await expect(launched.closed).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });

  it('enforces the 8 MiB single-line stdout limit with cli-native-restricted-stdout-line-limit and kills the process group', async () => {
    const fake = createFakeChild(77_777);
    const groupSignals: Array<[number, NodeJS.Signals]> = [];
    const delivered: string[] = [];

    const launched = startAgyPosixSandboxProcess(basePermit(), {
      spawn: (() => fake.proc) as unknown as typeof import('node:child_process').spawn,
      killProcessGroup: (pgid, sig) => {
        groupSignals.push([pgid, sig]);
        if (sig === 'SIGTERM') {
          queueMicrotask(() => fake.emitClose(null, 'SIGTERM'));
        }
      },
      killGraceMs: 50,
    });
    launched.child.onStdoutLine((line) => delivered.push(line));

    await vi.waitFor(() => expect(fake.proc.listenerCount('close')).toBeGreaterThan(0));
    const half = Buffer.alloc(MAX_POSIX_SANDBOX_STDOUT_LINE_BYTES / 2 + 1024, 0x61);
    fake.stdout.write(half);
    fake.stdout.write(half);

    await expect(launched.closed).rejects.toThrow('cli-native-restricted-stdout-line-limit');
    expect(delivered).toEqual([]);
    expect(groupSignals[0]).toEqual([77_777, 'SIGTERM']);
  });

  it('refuses untrusted home marker or ambient SSH_* environment variables before spawning', async () => {
    const spawnFn = vi.fn();
    const sshRun = startAgyPosixSandboxProcess(
      basePermit({
        environment: { HOME: home, USERPROFILE: home, SSH_AUTH_SOCK: '/tmp/foreign.sock' },
      }),
      { spawn: spawnFn as unknown as typeof import('node:child_process').spawn },
    );
    await expect(sshRun.closed).rejects.toThrow('cli-native-restricted-environment');
    expect(spawnFn).not.toHaveBeenCalled();

    await fs.writeFile(
      path.join(home, 'marker.json'),
      JSON.stringify({ pid: process.pid + 99_999, marker: 'foreign' }),
    );
    const foreignMarkerRun = startAgyPosixSandboxProcess(basePermit(), {
      spawn: spawnFn as unknown as typeof import('node:child_process').spawn,
    });
    await expect(foreignMarkerRun.closed).rejects.toThrow('cli-native-restricted-owner-marker');
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
