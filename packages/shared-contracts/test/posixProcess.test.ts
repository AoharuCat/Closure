import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS,
  WINDOWS_TASKKILL_NOT_FOUND_EXIT_CODE,
  createActiveChildGroupTracker,
  isDetachedProcessGroupSupported,
  isWindowsTaskkillNotFoundError,
  runDefaultTaskkill,
  sendPosixSignalWithFallback,
  terminateProcessTree,
} from '../src/platform/posixProcess';

function makeErrnoError(code: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('posixProcess platform primitives (mocked darwin/linux/win32)', () => {
  describe('isDetachedProcessGroupSupported', () => {
    it('returns true for darwin and linux, false for win32', () => {
      expect(isDetachedProcessGroupSupported('darwin')).toBe(true);
      expect(isDetachedProcessGroupSupported('linux')).toBe(true);
      expect(isDetachedProcessGroupSupported('win32')).toBe(false);
    });
  });

  describe('sendPosixSignalWithFallback', () => {
    it('sends signal to negative process group pid first and returns "group"', () => {
      const killFn = vi.fn(() => true);
      const res = sendPosixSignalWithFallback(4242, 'SIGTERM', { killFn });
      expect(res).toBe('group');
      expect(killFn).toHaveBeenCalledExactlyOnceWith(-4242, 'SIGTERM');
    });

    it('returns "esrch" immediately when group kill throws ESRCH without falling back', () => {
      const killFn = vi.fn(() => {
        throw makeErrnoError('ESRCH');
      });
      const res = sendPosixSignalWithFallback(4242, 'SIGTERM', { killFn });
      expect(res).toBe('esrch');
      expect(killFn).toHaveBeenCalledExactlyOnceWith(-4242, 'SIGTERM');
    });

    it('falls back to single pid on EPERM or EINVAL and returns "single"', () => {
      for (const code of ['EPERM', 'EINVAL'] as const) {
        const killFn = vi.fn((targetPid: number) => {
          if (targetPid < 0) throw makeErrnoError(code);
          return true;
        });
        const res = sendPosixSignalWithFallback(5001, 'SIGTERM', { killFn });
        expect(res).toBe('single');
        expect(killFn).toHaveBeenNthCalledWith(1, -5001, 'SIGTERM');
        expect(killFn).toHaveBeenNthCalledWith(2, 5001, 'SIGTERM');
      }
    });

    it('returns "esrch" if fallback single pid kill also encounters ESRCH', () => {
      const killFn = vi.fn((targetPid: number) => {
        if (targetPid < 0) throw makeErrnoError('EPERM');
        throw makeErrnoError('ESRCH');
      });
      const res = sendPosixSignalWithFallback(5002, 'SIGKILL', { killFn });
      expect(res).toBe('esrch');
      expect(killFn).toHaveBeenCalledTimes(2);
    });

    it('rethrows non-ESRCH errors from fallback single pid kill without swallowing', () => {
      const fallbackErr = makeErrnoError('EPERM', 'operation not permitted on pid');
      const killFn = vi.fn((targetPid: number) => {
        if (targetPid < 0) throw makeErrnoError('EPERM');
        throw fallbackErr;
      });
      expect(() => sendPosixSignalWithFallback(5003, 'SIGTERM', { killFn })).toThrow(fallbackErr);
    });

    it('skips process group kill when detachedGroup is false', () => {
      const killFn = vi.fn(() => true);
      const res = sendPosixSignalWithFallback(6001, 'SIGINT', { killFn, detachedGroup: false });
      expect(res).toBe('single');
      expect(killFn).toHaveBeenCalledExactlyOnceWith(6001, 'SIGINT');
    });

    it('returns "esrch" without calling killFn for invalid or non-positive pids', () => {
      const killFn = vi.fn(() => true);
      expect(sendPosixSignalWithFallback(0, 'SIGTERM', { killFn })).toBe('esrch');
      expect(sendPosixSignalWithFallback(-1, 'SIGTERM', { killFn })).toBe('esrch');
      expect(sendPosixSignalWithFallback(1.5, 'SIGTERM', { killFn })).toBe('esrch');
      expect(killFn).not.toHaveBeenCalled();
    });
  });

  describe('terminateProcessTree', () => {
    it('returns already-exited when isExited is already true or pid is invalid', async () => {
      const killFn = vi.fn(() => true);
      const taskkillFn = vi.fn();
      const res1 = await terminateProcessTree(4242, {
        platform: 'darwin',
        isExited: () => true,
        killFn,
      });
      const res2 = await terminateProcessTree(0, {
        platform: 'win32',
        taskkillFn,
      });
      expect(res1).toEqual({ method: 'already-exited', escalatedToSigkill: false });
      expect(res2).toEqual({ method: 'already-exited', escalatedToSigkill: false });
      expect(killFn).not.toHaveBeenCalled();
      expect(taskkillFn).not.toHaveBeenCalled();
    });

    it('uses taskkillFn on win32 without POSIX signals', async () => {
      const taskkillFn = vi.fn(async () => {});
      const killFn = vi.fn(() => true);
      const res = await terminateProcessTree(8080, {
        platform: 'win32',
        taskkillFn,
        killFn,
      });
      expect(res).toEqual({ method: 'taskkill', escalatedToSigkill: false });
      expect(taskkillFn).toHaveBeenCalledExactlyOnceWith(8080);
      expect(killFn).not.toHaveBeenCalled();
    });

    it('sends SIGTERM to group on darwin and does not escalate when process exits within graceMs', async () => {
      let probes = 0;
      const killFn = vi.fn((targetPid: number, signal: NodeJS.Signals | number) => {
        if (signal === 0) {
          probes += 1;
          if (probes >= 3) throw makeErrnoError('ESRCH');
          return true;
        }
        return true;
      });
      const sleepFn = vi.fn(async () => {});

      const res = await terminateProcessTree(7001, {
        platform: 'darwin',
        graceMs: 500,
        pollIntervalMs: 50,
        killFn,
        sleepFn,
      });

      expect(res).toEqual({ method: 'posix-group', escalatedToSigkill: false });
      expect(killFn).toHaveBeenCalledWith(-7001, 'SIGTERM');
      expect(killFn).not.toHaveBeenCalledWith(-7001, 'SIGKILL');
      expect(killFn).not.toHaveBeenCalledWith(7001, 'SIGKILL');
      expect(sleepFn).toHaveBeenCalledTimes(2);
    });

    it('supports custom graceSignal (SIGINT) on darwin', async () => {
      let alive = true;
      const killFn = vi.fn((_targetPid: number, signal: NodeJS.Signals | number) => {
        if (signal === 'SIGINT') {
          alive = false;
          return true;
        }
        if (signal === 0 && !alive) throw makeErrnoError('ESRCH');
        return true;
      });
      const sleepFn = vi.fn(async () => {});

      const res = await terminateProcessTree(7002, {
        platform: 'darwin',
        graceSignal: 'SIGINT',
        graceMs: 300,
        killFn,
        sleepFn,
      });

      expect(res).toEqual({ method: 'posix-group', escalatedToSigkill: false });
      expect(killFn).toHaveBeenCalledWith(-7002, 'SIGINT');
      expect(sleepFn).not.toHaveBeenCalled();
    });

    it('escalates SIGTERM -> SIGKILL on darwin when process stays alive past graceMs', async () => {
      let sigkilled = false;
      const killFn = vi.fn((_targetPid: number, signal: NodeJS.Signals | number) => {
        if (signal === 'SIGKILL') {
          sigkilled = true;
          return true;
        }
        if (signal === 0) {
          if (sigkilled) throw makeErrnoError('ESRCH');
          return true;
        }
        return true;
      });
      const sleepFn = vi.fn(async () => {});

      const res = await terminateProcessTree(7003, {
        platform: 'darwin',
        graceMs: 150,
        forceKillWaitMs: 100,
        pollIntervalMs: 50,
        killFn,
        sleepFn,
      });

      expect(res).toEqual({ method: 'posix-group', escalatedToSigkill: true });
      expect(killFn).toHaveBeenCalledWith(-7003, 'SIGTERM');
      expect(killFn).toHaveBeenCalledWith(-7003, 'SIGKILL');
      expect(sleepFn).toHaveBeenCalledTimes(3);
    });

    it('falls back to single pid on EPERM and escalates to single-pid SIGKILL on darwin', async () => {
      let sigkilled = false;
      const killFn = vi.fn((targetPid: number, signal: NodeJS.Signals | number) => {
        if (targetPid < 0) throw makeErrnoError('EPERM');
        if (signal === 'SIGKILL') {
          sigkilled = true;
          return true;
        }
        if (signal === 0) {
          if (sigkilled) throw makeErrnoError('ESRCH');
          return true;
        }
        return true;
      });
      const sleepFn = vi.fn(async () => {});

      const res = await terminateProcessTree(7004, {
        platform: 'darwin',
        graceMs: 100,
        forceKillWaitMs: 50,
        pollIntervalMs: 50,
        killFn,
        sleepFn,
      });

      expect(res).toEqual({ method: 'posix-single', escalatedToSigkill: true });
      expect(killFn).toHaveBeenCalledWith(-7004, 'SIGTERM');
      expect(killFn).toHaveBeenCalledWith(7004, 'SIGTERM');
      expect(killFn).toHaveBeenCalledWith(-7004, 'SIGKILL');
      expect(killFn).toHaveBeenCalledWith(7004, 'SIGKILL');
    });

    it('treats EPERM on kill(pid, 0) liveness probe as alive and escalates to SIGKILL', async () => {
      const signals: Array<[number, NodeJS.Signals | number]> = [];
      const killFn = vi.fn((targetPid: number, signal: NodeJS.Signals | number) => {
        signals.push([targetPid, signal]);
        if (signal === 0) throw makeErrnoError('EPERM');
        return true;
      });
      const sleepFn = vi.fn(async () => {});

      const res = await terminateProcessTree(7005, {
        platform: 'darwin',
        graceMs: 50,
        forceKillWaitMs: 50,
        pollIntervalMs: 50,
        killFn,
        sleepFn,
      });

      expect(res).toEqual({ method: 'posix-group', escalatedToSigkill: true });
      expect(signals.some(([p, s]) => p === -7005 && s === 'SIGKILL')).toBe(true);
    });

    it('returns posix-esrch immediately if initial signal encounters ESRCH', async () => {
      const killFn = vi.fn(() => {
        throw makeErrnoError('ESRCH');
      });
      const sleepFn = vi.fn(async () => {});

      const res = await terminateProcessTree(7006, {
        platform: 'darwin',
        killFn,
        sleepFn,
      });

      expect(res).toEqual({ method: 'posix-esrch', escalatedToSigkill: false });
      expect(sleepFn).not.toHaveBeenCalled();
    });
  });

  describe('createActiveChildGroupTracker', () => {
    it('tracks, deduplicates same pid, and supports idempotent untrack', () => {
      const tracker = createActiveChildGroupTracker();
      expect(tracker.size()).toBe(0);

      const noop = tracker.track(undefined, 'none');
      noop();
      expect(tracker.size()).toBe(0);

      const u1 = tracker.track(9001, 'llama');
      expect(tracker.size()).toBe(1);
      // Re-tracking same pid replaces without duplicating size; stale untrack is a no-op
      const u2 = tracker.track(9001, 'llama-restarted');
      expect(tracker.size()).toBe(1);
      u1();
      expect(tracker.size()).toBe(1);
      u2();
      expect(tracker.size()).toBe(0);
      u2();
      expect(tracker.size()).toBe(0);
    });

    it('forceKillAll isolates single-entry errors and reaps all remaining children idempotently', async () => {
      const tracker = createActiveChildGroupTracker();
      const exited: string[] = [];

      tracker.track(9101, 'failing-child', () => {
        exited.push('9101');
        throw new Error('onExit hook failure must not break sibling cleanup');
      });
      tracker.track(9102, 'healthy-child', () => {
        exited.push('9102');
      });

      const killFn = vi.fn((targetPid: number, signal: NodeJS.Signals | number) => {
        if (Math.abs(targetPid) === 9101) {
          throw makeErrnoError('EPERM', 'denied');
        }
        if (signal === 0) throw makeErrnoError('ESRCH');
        return true;
      });
      const sleepFn = vi.fn(async () => {});

      const first = await tracker.forceKillAll({
        platform: 'darwin',
        graceMs: 100,
        killFn,
        sleepFn,
      });

      expect(first.attempted).toBe(2);
      expect(first.terminated).toBe(1);
      expect(first.errors).toHaveLength(1);
      expect(first.errors[0]!.pid).toBe(9101);
      expect(first.errors[0]!.label).toBe('failing-child');
      expect(exited.sort()).toEqual(['9101', '9102']);
      expect(tracker.size()).toBe(0);

      // Idempotent second call does nothing
      const second = await tracker.forceKillAll({ platform: 'darwin', killFn, sleepFn });
      expect(second).toEqual({ attempted: 0, terminated: 0, errors: [] });
    });

    it('forceKillAll on win32 treats taskkill exit code 128 (already exited) as idempotent success without spurious errors', async () => {
      const tracker = createActiveChildGroupTracker();
      const exited: string[] = [];
      tracker.track(9201, 'already-exited-win-child', () => exited.push('9201'));

      const execFileFn = vi.fn((_file, _args, _options, callback: (err: Error | null) => void) => {
        const err = Object.assign(new Error('ERROR: The process "9201" not found.'), {
          code: WINDOWS_TASKKILL_NOT_FOUND_EXIT_CODE,
        });
        callback(err);
      });

      const summary = await tracker.forceKillAll({
        platform: 'win32',
        taskkillFn: (pid) => runDefaultTaskkill(pid, { execFileFn }),
      });

      expect(execFileFn).toHaveBeenCalledWith(
        expect.stringMatching(/[\\/]System32[\\/]taskkill\.exe$/i),
        ['/pid', '9201', '/T', '/F'],
        { windowsHide: true, timeout: DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS },
        expect.any(Function),
      );
      expect(summary).toEqual({ attempted: 1, terminated: 1, errors: [] });
      expect(exited).toEqual(['9201']);
      expect(tracker.size()).toBe(0);
    });
  });

  describe('runDefaultTaskkill (Windows timeout & exit code 128 idempotency)', () => {
    it('passes windowsHide: true and default timeout: 3000ms to execFile', async () => {
      const execFileFn = vi.fn((_file, _args, _options, callback: (err: Error | null) => void) => {
        callback(null);
      });

      await expect(runDefaultTaskkill(4321, { execFileFn })).resolves.toBeUndefined();
      expect(execFileFn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/[\\/]System32[\\/]taskkill\.exe$/i),
        ['/pid', '4321', '/T', '/F'],
        { windowsHide: true, timeout: 3000 },
        expect.any(Function),
      );
    });

    it('treats exit code 128 (number or string) as idempotent success', async () => {
      expect(isWindowsTaskkillNotFoundError({ code: 128 })).toBe(true);
      expect(isWindowsTaskkillNotFoundError({ code: '128' })).toBe(true);
      expect(isWindowsTaskkillNotFoundError({ code: 1 })).toBe(false);
      expect(isWindowsTaskkillNotFoundError(null)).toBe(false);

      for (const code of [128, '128'] as const) {
        const execFileFn = vi.fn(
          (_file, _args, _options, callback: (err: Error | null) => void) => {
            callback(Object.assign(new Error('process not found'), { code }));
          },
        );
        await expect(runDefaultTaskkill(4322, { execFileFn })).resolves.toBeUndefined();
      }
    });

    it('rejects non-128 errors (such as permission denied or timeout) without swallowing', async () => {
      const accessDenied = Object.assign(new Error('access denied'), { code: 1 });
      const execFileFn = vi.fn((_file, _args, _options, callback: (err: Error | null) => void) => {
        callback(accessDenied);
      });

      await expect(runDefaultTaskkill(4323, { execFileFn })).rejects.toBe(accessDenied);
    });
  });
});
