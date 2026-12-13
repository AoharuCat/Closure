import { describe, expect, it, vi } from 'vitest';
import { treeKillDispatch } from '../src/antigravityCli/driver';

describe('antigravityCli treeKillDispatch POSIX process-group handling', () => {
  it('invokes groupKill on POSIX and does NOT fall back to plainKill when ESRCH indicates process already exited', () => {
    const taskkill = vi.fn();
    const plainKill = vi.fn();
    const groupKill = vi.fn(() => {
      const err = new Error('ESRCH') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });

    treeKillDispatch({
      platform: 'linux',
      pid: 9876,
      taskkill,
      groupKill,
      plainKill,
    });

    expect(groupKill).toHaveBeenCalledExactlyOnceWith(9876);
    expect(taskkill).not.toHaveBeenCalled();
    expect(plainKill).not.toHaveBeenCalled();
  });

  it('falls back to plainKill on POSIX when groupKill throws a non-ESRCH error', () => {
    const taskkill = vi.fn();
    const plainKill = vi.fn();
    const groupKill = vi.fn(() => {
      const err = new Error('EPERM') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });

    treeKillDispatch({
      platform: 'linux',
      pid: 9876,
      taskkill,
      groupKill,
      plainKill,
    });

    expect(groupKill).toHaveBeenCalledExactlyOnceWith(9876);
    expect(plainKill).toHaveBeenCalledOnce();
  });

  it('never calls groupKill or taskkill when pid is <= 0 or non-integer (guards against process.kill(-0/-1))', () => {
    for (const badPid of [0, -1, -42, Number.NaN, 1.5]) {
      const taskkill = vi.fn();
      const plainKill = vi.fn();
      const groupKill = vi.fn();

      treeKillDispatch({
        platform: 'linux',
        pid: badPid,
        taskkill,
        groupKill,
        plainKill,
      });

      expect(groupKill).not.toHaveBeenCalled();
      expect(taskkill).not.toHaveBeenCalled();
      expect(plainKill).toHaveBeenCalledOnce();
    }
  });
});
