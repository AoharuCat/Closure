import { afterEach, describe, expect, it, vi } from 'vitest';
import { withViewTransition } from '../src/shared/utils/viewTransition';

describe('withViewTransition (M-P1-15)', () => {
  const originalStartViewTransition = (document as Document & { startViewTransition?: unknown })
    .startViewTransition;

  afterEach(() => {
    delete document.documentElement.dataset.motion;
    delete document.documentElement.dataset.themeSwitching;
    if (originalStartViewTransition === undefined) {
      delete (document as Document & { startViewTransition?: unknown }).startViewTransition;
    } else {
      (document as Document & { startViewTransition?: unknown }).startViewTransition =
        originalStartViewTransition;
    }
    vi.restoreAllMocks();
  });

  it('catches rejections on ready, updateCallbackDone, and finished without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const update = vi.fn();
      (document as Document & { startViewTransition?: unknown }).startViewTransition = vi.fn(
        (cb: () => void) => {
          cb();
          return {
            ready: Promise.reject(new DOMException('Transition aborted', 'InvalidStateError')),
            updateCallbackDone: Promise.reject(
              new DOMException('Timeout in DOM update', 'TimeoutError'),
            ),
            finished: Promise.reject(new DOMException('Transition aborted', 'AbortError')),
          };
        },
      );

      withViewTransition(update);
      expect(update).toHaveBeenCalledTimes(1);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      expect(document.documentElement.dataset.themeSwitching).toBeUndefined();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('skips in-flight transition on rapid consecutive switches and keeps data-theme-switching until last finishes', async () => {
    let resolveSecond!: () => void;
    const skipFirst = vi.fn();
    let call = 0;

    (document as Document & { startViewTransition?: unknown }).startViewTransition = vi.fn(
      (cb: () => void) => {
        call += 1;
        cb();
        if (call === 1) {
          return {
            ready: Promise.resolve(),
            updateCallbackDone: Promise.resolve(),
            finished: new Promise(() => {}),
            skipTransition: skipFirst,
          };
        }
        return {
          ready: Promise.resolve(),
          updateCallbackDone: Promise.resolve(),
          finished: new Promise<void>((res) => {
            resolveSecond = res;
          }),
        };
      },
    );

    const u1 = vi.fn();
    const u2 = vi.fn();
    withViewTransition(u1);
    expect(document.documentElement.dataset.themeSwitching).toBe('1');

    withViewTransition(u2);
    expect(skipFirst).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.themeSwitching).toBe('1');

    resolveSecond();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(document.documentElement.dataset.themeSwitching).toBeUndefined();
  });

  it('falls back cleanly when startViewTransition throws synchronously', () => {
    const update = vi.fn();
    (document as Document & { startViewTransition?: unknown }).startViewTransition = vi.fn(() => {
      throw new DOMException('Invalid state', 'InvalidStateError');
    });

    expect(() => withViewTransition(update)).not.toThrow();
    expect(update).toHaveBeenCalledTimes(1);
  });
});
