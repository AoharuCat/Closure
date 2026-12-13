import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../src/shared/store/appStore';
import {
  acknowledgePendingEditFailure,
  capturePendingEditFailure,
  coordinatePendingEdit,
  flushAllPendingEdits,
  getPendingEditDiagnostics,
  hasPendingEdits,
  registerPendingEdit,
  resetPendingEditCoordinatorForTests,
  waitForIdle,
} from '../src/shared/store/pendingEditCoordinator';
import { flushAllBeforeSaveOrCommit, useCloseGuard } from '../src/shared/hooks/useCloseGuard';
import { _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import {
  __clearAgentStreamBuffers,
  bufferChildStreamDelta,
  bufferStreamDelta,
  ensureChildStartedPlaceholder,
  purgeSessionStreams,
  settleStreamPlaceholder,
  type StreamBufferStore,
} from '../src/shared/store/agentStreamBuffer';
import {
  useAgentStreamStatus,
  useAgentStreamSummary,
} from '../src/shared/store/agentStreamSummary';
import type { AgentMessage } from '../src/shared/api/agent';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeStreamStore(sessionId: string): StreamBufferStore {
  let state: { agentSessionId: string | null; agentMessages: AgentMessage[] } = {
    agentSessionId: sessionId,
    agentMessages: [],
  };
  return {
    getState: () => state,
    setState: (partial) => {
      const patch = typeof partial === 'function' ? partial(state) : partial;
      state = { ...state, ...patch };
    },
  };
}

describe('W4A PendingEditCoordinator (StoryForge MIT adaptation) & CloseGuard', () => {
  beforeEach(() => {
    resetPendingEditCoordinatorForTests();
  });

  afterEach(() => {
    resetPendingEditCoordinatorForTests();
    vi.restoreAllMocks();
  });

  it('serializes per-key writes, drains chained writes on flush, and tracks idle state', async () => {
    const order: string[] = [];
    const first = createDeferred<void>();
    let dirty = true;

    const unregister = registerPendingEdit(
      () => {
        dirty = false;
        void coordinatePendingEdit({
          key: 'chapter:1',
          persist: async () => {
            order.push('second');
          },
        });
      },
      { id: 'draft-ch1', isDirty: () => dirty },
    );

    try {
      expect(hasPendingEdits()).toBe(true);

      const firstWrite = coordinatePendingEdit({
        key: 'chapter:1',
        persist: async () => {
          order.push('first-start');
          await first.promise;
          order.push('first-end');
        },
      });

      const idleTimedOut = await waitForIdle(5);
      expect(idleTimedOut).toBe(false);

      const flushPromise = flushAllPendingEdits();
      first.resolve();
      await firstWrite;
      const receipt = await flushPromise;

      expect(order).toEqual(['first-start', 'first-end', 'second']);
      expect(receipt).toEqual({
        version: 1,
        draftFlushersInvoked: 1,
        writesAwaited: 2,
        failedKeys: [],
        errors: [],
      });
      expect(hasPendingEdits()).toBe(false);
      expect(await waitForIdle(50)).toBe(true);
    } finally {
      unregister();
    }
  });

  it('fails closed on rejected write until acknowledged or superseded by a successful write', async () => {
    const boom = new Error('disk full');
    await expect(
      coordinatePendingEdit({
        key: 'setting:world',
        persist: async () => {
          throw boom;
        },
      }),
    ).rejects.toThrow('disk full');

    expect(hasPendingEdits()).toBe(true);
    expect(getPendingEditDiagnostics().failedKeys).toEqual(['setting:world']);
    await expect(flushAllPendingEdits()).rejects.toThrow('disk full');

    const token = capturePendingEditFailure(boom);
    expect(token).toBeDefined();
    acknowledgePendingEditFailure({ token: token!, decision: 'abandon-command' });
    expect(hasPendingEdits()).toBe(false);
    const receipt = await flushAllPendingEdits();
    expect(receipt.failedKeys).toEqual([]);
  });

  it('integrates with useCloseGuard flushAllBeforeSaveOrCommit and localizes pendingEditFailures via translateOr', async () => {
    const flushDirtySpy = vi
      .spyOn(useAppStore.getState(), 'flushDirty')
      .mockResolvedValue({ failed: [] });
    const hasUnsavedSpy = vi
      .spyOn(useAppStore.getState(), 'hasUnsavedProjectChanges')
      .mockReturnValue(false);
    const unregister = registerPendingEdit(
      async () => {
        throw new Error('outline-draft-failed');
      },
      { id: 'outline-draft', labelKey: 'outline.draft' },
    );

    let beforeCloseCb: (() => Promise<void>) | null = null;
    const confirmClose = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const prevDesktop = (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      system: {
        onBeforeClose: (cb: () => Promise<void>) => {
          beforeCloseCb = cb;
          return () => {
            beforeCloseCb = null;
          };
        },
        confirmClose,
      },
    };
    _seedI18nMessagesForTest('zh-CN', {
      outline: { draft: '大纲草稿' },
      fileEditor: {
        saveFailedOnClose: '保存失败：{names}',
        saveFailedToast: '保存失败：{names}',
        projectUnsavedOnClose: '未保存',
        projectUnsavedToast: '未保存',
      },
    });
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as never);

    try {
      const outcome = await flushAllBeforeSaveOrCommit({ restoreFocus: false });
      expect(outcome.pendingEditFailures).toEqual(['outline.draft']);
      expect(outcome.error).toContain('outline-draft-failed');
      expect(flushDirtySpy).toHaveBeenCalledTimes(1);

      const { unmount } = renderHook(() => useCloseGuard());
      expect(beforeCloseCb).not.toBeNull();
      await act(async () => {
        await beforeCloseCb?.();
      });
      expect(confirmSpy).toHaveBeenCalledWith('保存失败：大纲草稿');
      expect(confirmClose).not.toHaveBeenCalled();
      unmount();
      expect(hasUnsavedSpy).toHaveBeenCalled();
    } finally {
      unregister();
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = prevDesktop;
    }
  });

  it('cleans up idleWaiters on waitForIdle timeout without leaking listeners', async () => {
    const stuck = createDeferred<void>();
    const write = coordinatePendingEdit({
      key: 'chapter:slow',
      persist: async () => {
        await stuck.promise;
      },
    });

    const timedOut = await waitForIdle(10);
    expect(timedOut).toBe(false);
    // Timeout must remove the waiter immediately and terminate waitLoop
    expect(getPendingEditDiagnostics().idleWaiterCount).toBe(0);

    stuck.resolve();
    await write;
    expect(await waitForIdle(50)).toBe(true);
    expect(getPendingEditDiagnostics().idleWaiterCount).toBe(0);
  });

  it('Micro P1-6: synchronous throw in first flusher never skips subsequent flushers or pendingWrites drain, honoring throwOnError: false and true', async () => {
    const events: string[] = [];
    const inFlightGate = createDeferred<void>();
    const chainedGate = createDeferred<void>();

    const existingWrite = coordinatePendingEdit({
      key: 'existing:in-flight',
      persist: async () => {
        events.push('existing:start');
        await inFlightGate.promise;
        events.push('existing:done');
      },
    });

    const unregister1 = registerPendingEdit(
      () => {
        events.push('flusher1:sync-throw');
        throw new Error('sync flusher boom');
      },
      { id: 'sync-flusher', labelKey: 'outline.syncBoom' },
    );
    const unregister2 = registerPendingEdit(
      () => {
        events.push('flusher2:ran');
        void coordinatePendingEdit({
          key: 'chapter:2',
          persist: async () => {
            events.push('chained:start');
            await chainedGate.promise;
            events.push('chained:done');
          },
        });
      },
      { id: 'healthy-flusher' },
    );
    const unregister3 = registerPendingEdit(
      async () => {
        events.push('flusher3:async-reject');
        throw new Error('async flusher boom');
      },
      { id: 'async-flusher', labelKey: 'setting.asyncBoom' },
    );

    try {
      // 1. { throwOnError: false } must resolve (never reject), run flusher #2/#3, and drain all writes
      const nonThrowingFlush = flushAllPendingEdits({ throwOnError: false });
      inFlightGate.resolve();
      chainedGate.resolve();
      await existingWrite;
      const receipt = await nonThrowingFlush;

      expect(events).toContain('flusher1:sync-throw');
      expect(events).toContain('flusher2:ran');
      expect(events).toContain('flusher3:async-reject');
      expect(events).toContain('existing:done');
      expect(events).toContain('chained:done');
      expect(receipt).toEqual({
        version: 1,
        draftFlushersInvoked: 3,
        writesAwaited: 2,
        failedKeys: ['outline.syncBoom', 'setting.asyncBoom'],
        errors: ['sync flusher boom', 'async flusher boom'],
      });
      expect(hasPendingEdits()).toBe(false);

      // 2. { throwOnError: true } (and default) still runs subsequent flushers + drains writes, then aggregates errors
      events.length = 0;
      const secondGate = createDeferred<void>();
      unregister3();
      const unregister4 = registerPendingEdit(
        () => {
          events.push('flusher4:enqueued-write');
          void coordinatePendingEdit({
            key: 'chapter:3',
            persist: async () => {
              await secondGate.promise;
              events.push('chapter3:done');
            },
          });
        },
        { id: 'flusher-4' },
      );
      try {
        const throwingFlush = flushAllPendingEdits({ throwOnError: true });
        secondGate.resolve();
        await expect(throwingFlush).rejects.toThrow('sync flusher boom');
        expect(events).toContain('flusher2:ran');
        expect(events).toContain('flusher4:enqueued-write');
        expect(events).toContain('chapter3:done');
      } finally {
        unregister4();
      }
    } finally {
      unregister1();
      unregister2();
      unregister3();
    }
  });

  it('Micro P1-6: useCloseGuard still flushes dirty project state and prompts confirm dialog when a registered flusher throws synchronously', async () => {
    const flushDirtySpy = vi
      .spyOn(useAppStore.getState(), 'flushDirty')
      .mockResolvedValue({ failed: [] });
    const hasUnsavedSpy = vi
      .spyOn(useAppStore.getState(), 'hasUnsavedProjectChanges')
      .mockReturnValue(false);
    const secondFlusher = vi.fn();

    const unregister1 = registerPendingEdit(
      () => {
        throw new Error('sync-outline-crash');
      },
      { id: 'outline-draft', labelKey: 'outline.draft' },
    );
    const unregister2 = registerPendingEdit(secondFlusher, { id: 'second-draft' });

    let beforeCloseCb: (() => Promise<void>) | null = null;
    const confirmClose = vi.fn();
    const cancelClose = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const prevDesktop = (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      system: {
        onBeforeClose: (cb: () => Promise<void>) => {
          beforeCloseCb = cb;
          return () => {
            beforeCloseCb = null;
          };
        },
        confirmClose,
        cancelClose,
      },
    };
    _seedI18nMessagesForTest('zh-CN', {
      outline: { draft: '大纲草稿' },
      fileEditor: {
        saveFailedOnClose: '保存失败：{names}',
        saveFailedToast: '保存失败：{names}',
        projectUnsavedOnClose: '未保存',
        projectUnsavedToast: '未保存',
      },
    });
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as never);

    try {
      const { unmount } = renderHook(() => useCloseGuard());
      expect(beforeCloseCb).not.toBeNull();
      await act(async () => {
        await beforeCloseCb?.();
      });
      expect(secondFlusher).toHaveBeenCalledTimes(1);
      expect(flushDirtySpy).toHaveBeenCalledTimes(1);
      expect(hasUnsavedSpy).toHaveBeenCalled();
      expect(confirmSpy).toHaveBeenCalledWith('保存失败：大纲草稿');
      expect(confirmClose).toHaveBeenCalledTimes(1);
      expect(cancelClose).not.toHaveBeenCalled();
      unmount();
    } finally {
      unregister1();
      unregister2();
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = prevDesktop;
    }
  });
});

describe('W4A agentStreamSummary (useSyncExternalStore)', () => {
  beforeEach(() => {
    __clearAgentStreamBuffers();
  });

  afterEach(() => {
    __clearAgentStreamBuffers();
  });

  it('isolates high-frequency text deltas behind shallow-compared summaries', () => {
    const store = makeFakeStreamStore('sess-1');
    let statusRenders = 0;
    let coarseRenders = 0;

    const statusHook = renderHook(() => {
      statusRenders += 1;
      return useAgentStreamStatus('sess-1');
    });
    const coarseHook = renderHook(() => {
      coarseRenders += 1;
      return useAgentStreamSummary('sess-1', { granularity: 'coarse', charBucketSize: 64 });
    });

    expect(statusHook.result.current.isStreaming).toBe(false);
    expect(statusRenders).toBe(1);
    expect(coarseRenders).toBe(1);

    act(() => {
      bufferStreamDelta(store, 'sess-1', 'msg-1', 'text', 'Hello');
    });
    expect(statusHook.result.current.isStreaming).toBe(true);
    expect(statusHook.result.current.activeMessageId).toBe('msg-1');
    const rendersAfterStartStatus = statusRenders;
    const rendersAfterStartCoarse = coarseRenders;

    // 20 tiny deltas staying under 64 chars must NOT trigger status or coarse re-renders!
    act(() => {
      for (let i = 0; i < 20; i += 1) {
        bufferStreamDelta(store, 'sess-1', 'msg-1', 'text', 'a');
      }
    });
    expect(statusRenders).toBe(rendersAfterStartStatus);
    expect(coarseRenders).toBe(rendersAfterStartCoarse);

    // Tool delta updates streamingToolName
    act(() => {
      bufferStreamDelta(store, 'sess-1', 'msg-1', 'tool', '', 'inspect_world');
    });
    expect(statusHook.result.current.streamingToolName).toBe('inspect_world');

    // Child stream increments activeChildCount isolated to sess-1
    act(() => {
      ensureChildStartedPlaceholder(store, 'sess-1', {
        childSessionId: 'child-1',
        source: 'subagent',
        role: 'critic',
        depth: 1,
      });
      bufferChildStreamDelta(
        store,
        'sess-1',
        { childSessionId: 'child-1', source: 'subagent', role: 'critic', depth: 1 },
        'child-msg-1',
        'text',
        'critique',
      );
    });
    expect(statusHook.result.current.activeChildCount).toBe(1);

    // Settling leader and purging session returns to idle
    act(() => {
      settleStreamPlaceholder(store, 'sess-1', {
        id: 'msg-1',
        role: 'assistant',
        content: 'done',
        createdAt: Date.now(),
      });
      purgeSessionStreams(store, 'sess-1');
    });
    expect(statusHook.result.current.isStreaming).toBe(false);
    expect(statusHook.result.current.activeChildCount).toBe(0);
    expect(coarseHook.result.current.textChars).toBe(0);
  });
});
