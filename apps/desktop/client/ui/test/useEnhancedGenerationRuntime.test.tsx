import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnhancedRuntimeGoal } from '@closure/shared-contracts';
import {
  computeNextEnhancedPollDelayMs,
  entryNeedsActivePolling,
  useEnhancedGenerationRuntime,
} from '../src/shared/hooks/useEnhancedGenerationRuntime';
import {
  enhancedRuntimeRefKey,
  enhancedRuntimeScopeKey,
  useEnhancedGenerationRuntimeStore,
  type EnhancedRuntimeEntry,
} from '../src/shared/store/enhancedGenerationRuntimeStore';

function makeGoal(overrides: Partial<EnhancedRuntimeGoal> = {}): EnhancedRuntimeGoal {
  return {
    ref: {
      operation: {
        projectPath: '/proj-idle',
        sessionId: 'sess-1',
        originalRequestId: 'req-1',
      },
      goalKey: 'goal-1',
    },
    family: 'write',
    stage: 'resource-paused',
    running: false,
    completed: false,
    canContinue: true,
    publication: 'pending',
    revision: 2,
    ...overrides,
  } as EnhancedRuntimeGoal;
}

describe('useEnhancedGenerationRuntime polling guardrails', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useEnhancedGenerationRuntimeStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    useEnhancedGenerationRuntimeStore.getState().reset();
  });

  it('polls only when busy !== null or goal.running === true (never spins on static paused goals)', () => {
    const paused: EnhancedRuntimeEntry = { goal: makeGoal(), busy: null };
    const completedPending: EnhancedRuntimeEntry = {
      goal: makeGoal({
        completed: true,
        stage: 'completed' as EnhancedRuntimeGoal['stage'],
        publication: 'confirmed',
        originalWorkflowPending: true,
        canContinue: true,
        running: false,
      }),
      busy: null,
    };
    const cancelled: EnhancedRuntimeEntry = {
      goal: makeGoal({ stage: 'cancelled', canContinue: false, running: false }),
      busy: null,
    };
    const running: EnhancedRuntimeEntry = {
      goal: makeGoal({ stage: 'tvd', running: true }),
      busy: null,
    };
    const continuing: EnhancedRuntimeEntry = {
      goal: makeGoal({ stage: 'resource-paused', running: false }),
      busy: 'continue',
    };

    expect(entryNeedsActivePolling(paused)).toBe(false);
    expect(entryNeedsActivePolling(completedPending)).toBe(false);
    expect(entryNeedsActivePolling(cancelled)).toBe(false);
    expect(entryNeedsActivePolling(running)).toBe(true);
    expect(entryNeedsActivePolling(continuing)).toBe(true);

    const refKey = enhancedRuntimeRefKey(paused.goal.ref);
    expect(
      computeNextEnhancedPollDelayMs(
        { status: 'available', refs: [refKey] },
        { [refKey]: paused },
        0,
      ),
    ).toEqual({ delayMs: null, nextIdleAttempts: 0 });
    expect(
      computeNextEnhancedPollDelayMs(
        { status: 'available', refs: [refKey] },
        { [refKey]: running },
        0,
      ),
    ).toEqual({ delayMs: 2000, nextIdleAttempts: 0 });
    expect(
      computeNextEnhancedPollDelayMs(
        { status: 'available', refs: [refKey] },
        { [refKey]: continuing },
        0,
      ),
    ).toEqual({ delayMs: 2000, nextIdleAttempts: 0 });
  });

  it('does not schedule infinite 2s idle polling for paused goals and re-arms cleanly when an entry becomes active', async () => {
    const scope = { kind: 'session' as const, projectPath: '/proj-idle', sessionId: '*' };
    const scopeKey = enhancedRuntimeScopeKey(scope);
    const pausedGoal = makeGoal();
    const refKey = enhancedRuntimeRefKey(pausedGoal.ref);
    const refreshSpy = vi.fn(async () => {
      const currentEntry = useEnhancedGenerationRuntimeStore.getState().entries[refKey];
      useEnhancedGenerationRuntimeStore.setState({
        snapshots: { [scopeKey]: { status: 'available', refs: [refKey] } },
        entries: {
          [refKey]: currentEntry ?? { goal: pausedGoal, busy: null },
        },
      });
    });

    useEnhancedGenerationRuntimeStore.setState({
      snapshots: {},
      entries: {},
      refresh: refreshSpy,
    });

    const { result, unmount } = renderHook(() => useEnhancedGenerationRuntime(scope));

    await act(async () => {
      await Promise.resolve();
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Advance 60 seconds at idle with a static resource-paused goal: ZERO extra polls.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Explicit refresh() still updates paused eligibility on demand without restarting an idle loop.
    await act(async () => {
      await result.current.refresh();
    });
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    // Transition entry into active continuation (busy === 'continue'): re-arms 2s poll.
    act(() => {
      useEnhancedGenerationRuntimeStore.setState({
        entries: { [refKey]: { goal: pausedGoal, busy: 'continue' } },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(refreshSpy).toHaveBeenCalledTimes(3);

    // Settle back to paused (busy === null, running === false): stops polling again.
    act(() => {
      useEnhancedGenerationRuntimeStore.setState({
        entries: { [refKey]: { goal: pausedGoal, busy: null } },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(refreshSpy).toHaveBeenCalledTimes(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(refreshSpy).toHaveBeenCalledTimes(4);
    unmount();
  });

  it('shortens an armed slow backoff timer to ACTIVE_POLL_MS (2s) when an entry becomes active', async () => {
    const scope = { kind: 'session' as const, projectPath: '/proj-idle', sessionId: '*' };
    const scopeKey = enhancedRuntimeScopeKey(scope);
    const activeGoal = makeGoal({ stage: 'tvd', running: true });
    const refKey = enhancedRuntimeRefKey(activeGoal.ref);
    const refreshSpy = vi.fn(async () => {
      const current = useEnhancedGenerationRuntimeStore.getState();
      if (current.entries[refKey]) {
        useEnhancedGenerationRuntimeStore.setState({
          snapshots: { [scopeKey]: { status: 'available', refs: [refKey] } },
        });
        return;
      }
      // Initial empty available snapshot arms the 10s slow backoff timer.
      useEnhancedGenerationRuntimeStore.setState({
        snapshots: { [scopeKey]: { status: 'available', refs: [] } },
      });
    });

    useEnhancedGenerationRuntimeStore.setState({
      snapshots: {},
      entries: {},
      refresh: refreshSpy,
    });

    const { unmount } = renderHook(() => useEnhancedGenerationRuntime(scope));
    await act(async () => {
      await Promise.resolve();
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // An active entry appears while the 10s backoff timer is armed.
    act(() => {
      useEnhancedGenerationRuntimeStore.setState({
        snapshots: { [scopeKey]: { status: 'available', refs: [refKey] } },
        entries: { [refKey]: { goal: activeGoal, busy: null } },
      });
    });

    // Must poll at 2s instead of waiting out the remaining 10s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    unmount();
  });
});
