import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';

vi.mock('node:child_process', () => ({ spawn: vi.fn(), execFile: vi.fn() }));

import { spawn as mockedSpawn, execFile as mockedExecFile } from 'node:child_process';
import { spawnRealCli } from '../src/antigravityCli/driver';

type FakeStream = EventEmitter & { setEncoding: (enc: string) => void };
type FakeWritable = EventEmitter & { write: (chunk: string) => boolean; end: () => void };

interface FakeNodeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdin: FakeWritable;
  stdout: FakeStream;
  stderr: FakeStream;
  kill: ReturnType<typeof vi.fn>;
}

function makeErrnoError(code: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function makeFakeNodeChild(pid = 5151): FakeNodeChild {
  const proc = new EventEmitter() as FakeNodeChild;
  proc.pid = pid;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdin = Object.assign(new EventEmitter(), {
    write: vi.fn(() => true),
    end: vi.fn(),
  }) as FakeWritable;
  proc.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() }) as FakeStream;
  proc.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() }) as FakeStream;
  proc.kill = vi.fn();
  return proc;
}

function armSpawn(pid = 5151): FakeNodeChild {
  const fake = makeFakeNodeChild(pid);
  vi.mocked(mockedSpawn).mockImplementation(() => fake as unknown as ChildProcess);
  return fake;
}

describe('antigravityCli driver POSIX process-group kill (mocked darwin)', () => {
  const originalPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(mockedSpawn).mockReset();
    vi.mocked(mockedExecFile).mockReset();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalPlatformDesc !== undefined) {
      Object.defineProperty(process, 'platform', originalPlatformDesc);
    }
  });

  it('spawns detached: true on darwin for process-group isolation', () => {
    armSpawn(5151);
    spawnRealCli('agy', ['--version'], { cwd: '/tmp' });
    expect(mockedSpawn).toHaveBeenCalledWith(
      'agy',
      ['--version'],
      expect.objectContaining({ detached: true, shell: false }),
    );
  });

  it('sends SIGTERM to -pid and avoids SIGKILL when child exits within grace period', async () => {
    const fake = armSpawn(5201);
    const child = spawnRealCli('agy', [], { cwd: '/tmp' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM') {
        setTimeout(() => {
          fake.exitCode = 0;
          fake.emit('close', 0);
        }, 120);
      }
      return true;
    });

    try {
      child.kill();
      expect(killSpy).toHaveBeenCalledWith(-5201, 'SIGTERM');
      expect(mockedExecFile).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2000);
      expect(killSpy).not.toHaveBeenCalledWith(-5201, 'SIGKILL');
      expect(killSpy).not.toHaveBeenCalledWith(5201, 'SIGKILL');
      expect(fake.kill).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it('escalates SIGTERM -> SIGKILL to -pid after grace period when process refuses to exit', async () => {
    const fake = armSpawn(5202);
    const child = spawnRealCli('agy', [], { cwd: '/tmp' });
    let sigkilled = false;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGKILL') {
        sigkilled = true;
        return true;
      }
      if (signal === 0 && sigkilled) {
        throw makeErrnoError('ESRCH');
      }
      return true;
    });

    try {
      child.kill();
      expect(killSpy).toHaveBeenCalledWith(-5202, 'SIGTERM');

      // Before grace period elapses (1000ms < 1500ms): no SIGKILL yet
      await vi.advanceTimersByTimeAsync(1000);
      expect(killSpy).not.toHaveBeenCalledWith(-5202, 'SIGKILL');

      // After 1500ms grace period: escalates to SIGKILL
      await vi.advanceTimersByTimeAsync(1000);
      expect(killSpy).toHaveBeenCalledWith(-5202, 'SIGKILL');
      expect(fake.kill).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it('falls back to single pid on EPERM for both SIGTERM and SIGKILL escalation', async () => {
    const fake = armSpawn(5203);
    const child = spawnRealCli('agy', [], { cwd: '/tmp' });
    let sigkilled = false;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((targetPid, signal) => {
      if (targetPid < 0) throw makeErrnoError('EPERM');
      if (signal === 'SIGKILL') {
        sigkilled = true;
        return true;
      }
      if (signal === 0 && sigkilled) throw makeErrnoError('ESRCH');
      return true;
    });

    try {
      child.kill();
      expect(killSpy).toHaveBeenCalledWith(-5203, 'SIGTERM');
      expect(killSpy).toHaveBeenCalledWith(5203, 'SIGTERM');

      await vi.advanceTimersByTimeAsync(2000);
      expect(killSpy).toHaveBeenCalledWith(-5203, 'SIGKILL');
      expect(killSpy).toHaveBeenCalledWith(5203, 'SIGKILL');
      expect(fake.kill).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it('falls back to proc.kill() if both group and single kill fail with non-ESRCH error', async () => {
    const fake = armSpawn(5204);
    const child = spawnRealCli('agy', [], { cwd: '/tmp' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw makeErrnoError('EPERM');
    });

    try {
      child.kill();
      await vi.advanceTimersByTimeAsync(50);
      expect(fake.kill).toHaveBeenCalledTimes(1);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('is idempotent across repeated child.kill() calls and emits zero signals after exit', async () => {
    const fake = armSpawn(5205);
    const child = spawnRealCli('agy', [], { cwd: '/tmp' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) throw makeErrnoError('ESRCH');
      return true;
    });

    try {
      child.kill();
      child.kill();
      await vi.advanceTimersByTimeAsync(50);
      const sigtermCalls = killSpy.mock.calls.filter(([, sig]) => sig === 'SIGTERM');
      expect(sigtermCalls).toHaveLength(1);

      fake.emit('close', 0);
      killSpy.mockClear();
      child.kill();
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });
});
