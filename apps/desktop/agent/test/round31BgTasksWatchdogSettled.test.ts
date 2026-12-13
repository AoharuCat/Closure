import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BG_TASK_TIMEOUT_MS, BgTaskRegistry, type BgTaskOutcome } from '../src/runtime/bgTasks';
import { closeDb } from '../src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferredOutcome(): {
  promise: Promise<BgTaskOutcome>;
  resolve: (v: BgTaskOutcome) => void;
} {
  let resolve!: (v: BgTaskOutcome) => void;
  const promise = new Promise<BgTaskOutcome>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      closeDb(dir);
    } catch {
      /* ignore */
    }
    rmBestEffort(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Round 31 [Micro P1-1]: BgTaskRegistry watchdog timeout fires onSettled once without breaking R29 invariants', () => {
  it('fires onSettled with failed timeout outcome on watchdog expiry and does NOT fire a second time on self-triggered abort', async () => {
    vi.useFakeTimers();
    const projectDir = createTempDir('closure-r31-bg-wd-');
    const bgRegistry = new BgTaskRegistry();
    const onSettled = vi.fn(async () => {});
    const firstDeferred = deferredOutcome();

    const handle = bgRegistry.dispatchBg({
      parentSessionId: 'leader-1',
      projectPath: projectDir,
      role: 'researcher',
      prompt: '长耗时检索任务',
      notify: 'wake',
      start: ({ signal }) => {
        signal.addEventListener(
          'abort',
          () => {
            firstDeferred.resolve({ status: 'aborted' });
          },
          { once: true },
        );
        return { childSessionId: 'child-r31-1', outcome: firstDeferred.promise };
      },
      onSettled,
    });

    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(0);

    // Record is settled failed and onSettled fired exactly once with failed outcome (unblocks UI & wake)
    const rec = bgRegistry.get(handle.taskId);
    expect(rec?.status).toBe('failed');
    expect(rec?.error).toContain('看门狗强制结算');
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith({
      taskId: handle.taskId,
      childSessionId: 'child-r31-1',
      outcome: {
        status: 'failed',
        error: expect.stringContaining('看门狗强制结算'),
      },
    });

    // Leader can still resumeBg cleanly after watchdog timeout
    const secondDeferred = deferredOutcome();
    const resumed = bgRegistry.resumeBg({
      taskId: handle.taskId,
      projectPath: projectDir,
      initiatedBy: 'leader',
      start: () => ({ childSessionId: 'child-r31-1', outcome: secondDeferred.promise }),
      onSettled,
    });
    expect(resumed.ok).toBe(true);

    secondDeferred.resolve({ status: 'completed', content: '续跑成功' });
    await vi.advanceTimersByTimeAsync(0);

    expect(bgRegistry.get(handle.taskId)?.status).toBe('completed');
    expect(bgRegistry.get(handle.taskId)?.error).toBeUndefined();
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(onSettled).toHaveBeenLastCalledWith({
      taskId: handle.taskId,
      childSessionId: 'child-r31-1',
      outcome: { status: 'completed', content: '续跑成功' },
    });
    bgRegistry.__clearForTest();
  });

  it('fires onSettled on watchdog timeout even when outcome promise hangs forever, and isolates onSettled rejections', async () => {
    vi.useFakeTimers();
    const projectDir = createTempDir('closure-r31-bg-hang-');
    const bgRegistry = new BgTaskRegistry();
    const hanging = deferredOutcome();
    const onSettled = vi.fn(async () => {
      throw new Error('transient-notify-error');
    });

    const handle = bgRegistry.dispatchBg({
      parentSessionId: 'leader-1',
      projectPath: projectDir,
      role: 'researcher',
      prompt: '彻底悬挂任务',
      notify: 'wake',
      start: () => ({ childSessionId: 'child-hang', outcome: hanging.promise }),
      onSettled,
    });

    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(0);

    expect(bgRegistry.get(handle.taskId)?.status).toBe('failed');
    expect(onSettled).toHaveBeenCalledTimes(1);
    bgRegistry.__clearForTest();
  });

  it('notifies onSettled again when genuine late completed arrives before resume, and ignores stale completed after resume', async () => {
    vi.useFakeTimers();
    const projectDir = createTempDir('closure-r31-bg-late-');
    const bgRegistry = new BgTaskRegistry();

    // Case A: genuine late completed before resume -> clears error and fires onSettled(completed)
    const lateComplete = deferredOutcome();
    const onSettledLate = vi.fn(async () => {});
    const h1 = bgRegistry.dispatchBg({
      parentSessionId: 'leader-1',
      projectPath: projectDir,
      role: 'worker',
      prompt: 'late-complete',
      notify: 'toast',
      start: () => ({ childSessionId: 'c-late-1', outcome: lateComplete.promise }),
      onSettled: onSettledLate,
    });

    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(bgRegistry.get(h1.taskId)?.status).toBe('failed');
    expect(onSettledLate).toHaveBeenCalledTimes(1);
    expect(onSettledLate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        taskId: h1.taskId,
        outcome: expect.objectContaining({ status: 'failed' }),
      }),
    );

    lateComplete.resolve({ status: 'completed', content: '迟到成果' });
    await vi.advanceTimersByTimeAsync(0);
    expect(bgRegistry.get(h1.taskId)?.status).toBe('completed');
    expect(bgRegistry.get(h1.taskId)?.result?.content).toBe('迟到成果');
    expect(bgRegistry.get(h1.taskId)?.error).toBeUndefined();
    expect(onSettledLate).toHaveBeenCalledTimes(2);
    expect(onSettledLate).toHaveBeenNthCalledWith(2, {
      taskId: h1.taskId,
      childSessionId: 'c-late-1',
      outcome: { status: 'completed', content: '迟到成果' },
    });

    // Case B: resumed before old attempt resolves completed -> old attempt must NOT clobber or call onSettled
    const staleOld = deferredOutcome();
    const onSettledOld = vi.fn(async () => {});
    const onSettledNew = vi.fn(async () => {});
    const h2 = bgRegistry.dispatchBg({
      parentSessionId: 'leader-1',
      projectPath: projectDir,
      role: 'worker',
      prompt: 'resumed-before-late',
      notify: 'wake',
      start: () => ({ childSessionId: 'c-late-2', outcome: staleOld.promise }),
      onSettled: onSettledOld,
    });

    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(onSettledOld).toHaveBeenCalledTimes(1);

    const freshRun = deferredOutcome();
    const res = bgRegistry.resumeBg({
      taskId: h2.taskId,
      projectPath: projectDir,
      initiatedBy: 'leader',
      start: () => ({ childSessionId: 'c-late-2', outcome: freshRun.promise }),
      onSettled: onSettledNew,
    });
    expect(res.ok).toBe(true);

    staleOld.resolve({ status: 'completed', content: '旧轮过期成果' });
    await vi.advanceTimersByTimeAsync(0);
    expect(bgRegistry.get(h2.taskId)?.status).toBe('running');
    expect(onSettledOld).toHaveBeenCalledTimes(1);
    expect(onSettledNew).not.toHaveBeenCalled();

    // Resumed task watchdog timeout also fires onSettledNew
    await vi.advanceTimersByTimeAsync(BG_TASK_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(bgRegistry.get(h2.taskId)?.status).toBe('failed');
    expect(onSettledNew).toHaveBeenCalledTimes(1);
    expect(onSettledNew).toHaveBeenCalledWith({
      taskId: h2.taskId,
      childSessionId: 'c-late-2',
      outcome: {
        status: 'failed',
        error: expect.stringContaining('看门狗强制结算'),
      },
    });
    bgRegistry.__clearForTest();
  });
});
