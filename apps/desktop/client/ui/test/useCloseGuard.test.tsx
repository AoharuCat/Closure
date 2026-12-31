/** R5 复审：app-window 关闭守卫必须走统一 flushDirty——章节/项目 meta 待存不再被静默丢弃。 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeconJob } from '@closure/shared-contracts';
import { useCloseGuard } from '../src/shared/hooks/useCloseGuard';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeconStore } from '../src/shared/store/deconStore';
import { setHasActiveDeconJob } from '../src/shared/store/domainActiveRunRegistry';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';

type BeforeCloseHandler = (payload?: {
  hasActiveDecon?: boolean;
  activeWorkQuitConfirmed?: boolean;
}) => Promise<void>;

describe('useCloseGuard — window close vs pending metadata', () => {
  const original = useAppStore.getState();
  let handler: BeforeCloseHandler | null = null;
  const ackBeforeClose = vi.fn();
  const cancelClose = vi.fn();
  const confirmClose = vi.fn();
  const confirmDialog = vi.fn((): boolean => false);
  let showToast: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    handler = null;
    ackBeforeClose.mockReset();
    cancelClose.mockReset();
    confirmClose.mockReset();
    confirmDialog.mockReset();
    confirmDialog.mockReturnValue(false);
    (window as any).confirm = confirmDialog;
    (window as any).closureDesktop = {
      system: {
        onBeforeClose: (cb: BeforeCloseHandler) => {
          handler = cb;
          return () => {
            handler = null;
          };
        },
        ackBeforeClose,
        cancelClose,
        confirmClose,
      },
    };
    showToast = vi.spyOn(useToastStore.getState(), 'showToast');
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    useAppStore.setState(original, true);
    useDeconStore.setState({ deconJobs: [], deconProgress: {} });
    setHasActiveDeconJob(false);
    vi.restoreAllMocks();
    delete (window as any).confirm;
  });

  const renderGuard = () => {
    const hook = renderHook(() => useCloseGuard());
    expect(handler).toBeTypeOf('function');
    return hook;
  };

  it('metadata-only pending with a successful flush closes the window', async () => {
    const flushDirty = vi.fn(async () => ({ failed: [] as string[] }));
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      // No dirty text tabs — the pending state is chapters/meta only (the exact
      // case the old hasDirtyFiles()-only guard used to miss).
      chaptersMetaPending: true,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();
    await act(async () => {
      await handler!();
    });
    expect(ackBeforeClose).toHaveBeenCalledTimes(1);
    expect(flushDirty).toHaveBeenCalledTimes(1);
    expect(confirmClose).toHaveBeenCalledTimes(1);
    expect(cancelClose).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('failed metadata save keeps the window open by default and surfaces retry feedback', async () => {
    const flushDirty = vi.fn(async () => ({ failed: [] as string[], error: 'EPERM' }));
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      chaptersMetaPending: true,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();
    await act(async () => {
      await handler!();
    });
    expect(ackBeforeClose).toHaveBeenCalledTimes(1);
    expect(confirmClose).not.toHaveBeenCalled();
    expect(cancelClose).toHaveBeenCalledTimes(1);
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][0]).not.toMatch(/EPERM|\/tmp|\\/);
    hook.unmount();
  });

  it('explicit user choice still force-closes after a failed save', async () => {
    confirmDialog.mockReturnValue(true);
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      chaptersMetaPending: true,
      hasDirtyFiles: () => false,
      flushDirty: vi.fn(async () => ({ failed: [], error: 'EPERM' })),
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();
    await act(async () => {
      await handler!();
    });
    expect(ackBeforeClose).toHaveBeenCalledTimes(1);
    expect(confirmClose).toHaveBeenCalledTimes(1);
    expect(cancelClose).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('dirty text files still use the file-name confirm message', async () => {
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      hasDirtyFiles: () => true,
      flushDirty: vi.fn(async () => ({ failed: ['/novel/chapters/one.md'] })),
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();
    await act(async () => {
      await handler!();
    });
    expect(ackBeforeClose).toHaveBeenCalledTimes(1);
    expect(confirmClose).not.toHaveBeenCalled();
    expect(cancelClose).toHaveBeenCalledTimes(1);
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(String(confirmDialog.mock.calls[0][0])).toContain('one.md');
    hook.unmount();
  });

  it('nothing pending still routes through flushDirty and closes', async () => {
    const flushDirty = vi.fn(async () => ({ failed: [] as string[] }));
    useAppStore.setState({
      currentProject: null,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();
    await act(async () => {
      await handler!();
    });
    // Routing goes through the unified flush (whose real implementation
    // fast-paths with zero IPC when nothing is pending — covered in projectSlice).
    expect(ackBeforeClose).toHaveBeenCalledTimes(1);
    expect(flushDirty).toHaveBeenCalledTimes(1);
    expect(confirmClose).toHaveBeenCalledTimes(1);
    expect(cancelClose).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('acknowledges before-close immediately before a slow flush finishes', async () => {
    let resolveFlush!: (value: { failed: string[] }) => void;
    let markFlushStarted!: () => void;
    const flushStarted = new Promise<void>((resolve) => {
      markFlushStarted = resolve;
    });
    const flushDirty = vi.fn(
      () =>
        new Promise<{ failed: string[] }>((resolve) => {
          resolveFlush = resolve;
          markFlushStarted();
        }),
    );
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      chaptersMetaPending: false,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();

    const closePromise = handler!();
    // Ack must fire synchronously before any async flush starts/completes so main clears its watchdog.
    expect(ackBeforeClose).toHaveBeenCalledTimes(1);
    expect(confirmClose).not.toHaveBeenCalled();
    expect(cancelClose).not.toHaveBeenCalled();

    await flushStarted;
    expect(flushDirty).toHaveBeenCalledTimes(1);
    expect(confirmClose).not.toHaveBeenCalled();
    expect(cancelClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveFlush({ failed: [] });
      await closePromise;
    });
    expect(confirmClose).toHaveBeenCalledTimes(1);
    expect(cancelClose).not.toHaveBeenCalled();
    expect(ackBeforeClose.mock.invocationCallOrder[0]).toBeLessThan(
      flushDirty.mock.invocationCallOrder[0],
    );
    expect(ackBeforeClose.mock.invocationCallOrder[0]).toBeLessThan(
      confirmClose.mock.invocationCallOrder[0],
    );
    hook.unmount();
  });

  it('calls cancelClose and surfaces error feedback when flush throws', async () => {
    const flushDirty = vi.fn(async () => {
      throw new Error('disk offline');
    });
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      chaptersMetaPending: true,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();
    await act(async () => {
      await handler!();
    });
    expect(ackBeforeClose).toHaveBeenCalledTimes(1);
    expect(confirmClose).not.toHaveBeenCalled();
    expect(cancelClose).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('allows a clean second close attempt after user cancels the first close', async () => {
    const flushDirty = vi
      .fn()
      .mockResolvedValueOnce({ failed: [] as string[], error: 'EPERM' })
      .mockResolvedValueOnce({ failed: [] as string[] });
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      chaptersMetaPending: true,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();

    await act(async () => {
      await handler!();
    });
    expect(ackBeforeClose).toHaveBeenCalledTimes(1);
    expect(cancelClose).toHaveBeenCalledTimes(1);
    expect(confirmClose).not.toHaveBeenCalled();

    useAppStore.setState({ chaptersMetaPending: false } as any);
    await act(async () => {
      await handler!();
    });
    expect(ackBeforeClose).toHaveBeenCalledTimes(2);
    expect(cancelClose).toHaveBeenCalledTimes(1);
    expect(confirmClose).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('re-entrant before-close while flush is in flight re-acks without cancelling the active close', async () => {
    let resolveFlush!: (value: { failed: string[] }) => void;
    let markFlushStarted!: () => void;
    const flushStarted = new Promise<void>((resolve) => {
      markFlushStarted = resolve;
    });
    const flushDirty = vi.fn(
      () =>
        new Promise<{ failed: string[] }>((resolve) => {
          resolveFlush = resolve;
          markFlushStarted();
        }),
    );
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      chaptersMetaPending: false,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();

    const first = handler!();
    await flushStarted;
    await act(async () => {
      await handler!();
    });
    expect(ackBeforeClose).toHaveBeenCalledTimes(2);
    expect(flushDirty).toHaveBeenCalledTimes(1);
    expect(cancelClose).not.toHaveBeenCalled();
    expect(confirmClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveFlush({ failed: [] });
      await first;
    });
    expect(confirmClose).toHaveBeenCalledTimes(1);
    expect(cancelClose).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('works cleanly when preload omits optional ackBeforeClose and cancelClose hooks', async () => {
    (window as any).closureDesktop = {
      system: {
        onBeforeClose: (cb: BeforeCloseHandler) => {
          handler = cb;
          return () => {
            handler = null;
          };
        },
        confirmClose,
      },
    };
    const flushDirty = vi
      .fn()
      .mockResolvedValueOnce({ failed: [] as string[], error: 'EPERM' })
      .mockResolvedValueOnce({ failed: [] as string[] });
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      chaptersMetaPending: false,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    const hook = renderGuard();

    await act(async () => {
      await handler!();
    });
    expect(confirmClose).not.toHaveBeenCalled();

    await act(async () => {
      await handler!();
    });
    expect(confirmClose).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('prompts via confirmStore when a decon pipeline is running and stays open on cancel', async () => {
    const flushDirty = vi.fn(async () => ({ failed: [] as string[] }));
    useAppStore.setState({
      currentProject: null,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    useDeconStore.setState({
      deconJobs: [{ jobId: 'decon-1', status: 'running' } as DeconJob],
      deconProgress: {},
    });
    setHasActiveDeconJob(true);
    const hook = renderGuard();

    const firstClose = handler!();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    expect(confirmDialog).not.toHaveBeenCalled();

    await act(async () => {
      useConfirmStore.getState().resolveConfirm(false);
      await firstClose;
    });
    expect(confirmClose).not.toHaveBeenCalled();
    expect(cancelClose).toHaveBeenCalledTimes(1);

    const secondClose = handler!();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
      await secondClose;
    });
    expect(confirmClose).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('uses authoritative main-process hasActiveDecon and skips duplicate prompt after tray confirm', async () => {
    const flushDirty = vi.fn(async () => ({ failed: [] as string[] }));
    useAppStore.setState({
      currentProject: null,
      hasDirtyFiles: () => false,
      flushDirty,
      resolvedLocale: 'en-US',
    } as any);
    useDeconStore.setState({ deconJobs: [], deconProgress: {} });
    setHasActiveDeconJob(false);
    const hook = renderGuard();

    const first = handler!({ hasActiveDecon: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(false);
      await first;
    });
    expect(confirmClose).not.toHaveBeenCalled();
    expect(cancelClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      await handler!({ hasActiveDecon: true, activeWorkQuitConfirmed: true });
    });
    expect(useConfirmStore.getState().confirmOpen).toBe(false);
    expect(confirmClose).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('still prompts for running decon after confirming dirty discard and cancels cleanly', async () => {
    confirmDialog.mockReturnValue(true);
    useAppStore.setState({
      currentProject: { name: 'Novel', path: '/novel', type: 'novel' },
      chaptersMetaPending: true,
      hasDirtyFiles: () => false,
      flushDirty: vi.fn(async () => ({ failed: [], error: 'EPERM' })),
      resolvedLocale: 'en-US',
    } as any);
    useDeconStore.setState({ deconJobs: [], deconProgress: {} });
    setHasActiveDeconJob(false);
    const hook = renderGuard();

    const attempt = handler!({ hasActiveDecon: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(false);
      await attempt;
    });
    expect(confirmClose).not.toHaveBeenCalled();
    expect(cancelClose).toHaveBeenCalledTimes(1);
    hook.unmount();
  });
});
