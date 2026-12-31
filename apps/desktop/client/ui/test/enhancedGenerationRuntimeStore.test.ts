import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type {
  EnhancedGenerationRuntimeApi,
  EnhancedRuntimeGoal,
  EnhancedRuntimeListResult,
} from '@closure/shared-contracts';
import {
  createEnhancedGenerationRuntimeStore,
  enhancedRuntimeScopeKey,
  enhancedRuntimeRefKey,
  useEnhancedGenerationRuntimeStore,
  type EnhancedRuntimeScope,
} from '../src/shared/store/enhancedGenerationRuntimeStore';
import { useEnhancedGenerationRuntime } from '../src/shared/hooks/useEnhancedGenerationRuntime';
import { runProjectResets } from '../src/shared/store/resetRegistry';

const operation = { projectPath: '/work', sessionId: 'native', originalRequestId: 'request' };
const ref = { operation, goalKey: 'host-issued' };
const scope: EnhancedRuntimeScope = {
  kind: 'session',
  projectPath: '/work',
  sessionId: 'business-parent',
};
const key = enhancedRuntimeScopeKey(scope),
  refKey = enhancedRuntimeRefKey(ref);
const view = (changes: Partial<EnhancedRuntimeGoal> = {}): EnhancedRuntimeGoal => ({
  ref,
  family: 'write',
  running: false,
  completed: false,
  stage: 'resource-paused',
  publication: 'pending',
  revision: 2,
  canContinue: true,
  ...changes,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const api = {
  resolveGoals: vi.fn(),
  listGoals: vi.fn(),
  readGoal: vi.fn(),
  readContentRatings: vi.fn(),
  continueGoal: vi.fn(),
  cancelGoal: vi.fn(),
} satisfies EnhancedGenerationRuntimeApi;
beforeEach(() => {
  vi.resetAllMocks();
  useEnhancedGenerationRuntimeStore.getState().reset();
  api.resolveGoals.mockResolvedValue({ status: 'available', goals: [view()] });
  api.listGoals.mockResolvedValue({ status: 'available', goals: [view()] });
  api.readGoal.mockResolvedValue({ status: 'available', goal: view() });
  api.readContentRatings.mockResolvedValue({
    status: 'available',
    ref,
    sources: [],
    candidateSummaries: [{ status: 'unknown', complete: false, cache: 'miss' }],
  });
  api.continueGoal.mockResolvedValue({
    status: 'available',
    goal: view({ revision: 3, stage: 'normal', running: true, canContinue: false }),
  });
  api.cancelGoal.mockResolvedValue({
    status: 'available',
    goal: view({ revision: 3, stage: 'cancelled', canContinue: false }),
  });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { chapter: { ...api } },
  });
});
describe('activity enhanced runtime resolution', () => {
  const activity: EnhancedRuntimeScope = {
    kind: 'activity',
    projectPath: '/work',
    activityId: 'activity-1',
  };
  it('resolves an activity to the host-issued ref and continues that exact goal with explicit caps', async () => {
    const store = createEnhancedGenerationRuntimeStore(api, () => 'activity-continue');
    const waiting = deferred<EnhancedRuntimeListResult>();
    api.resolveGoals.mockReturnValueOnce(waiting.promise);
    const read = store.getState().refresh(activity);
    expect(store.getState().refresh(activity)).toBe(read);
    expect(api.resolveGoals).toHaveBeenCalledExactlyOnceWith({
      projectPath: '/work',
      activityId: 'activity-1',
    });
    expect(api.listGoals).not.toHaveBeenCalled();
    expect(api.continueGoal).not.toHaveBeenCalled();
    waiting.resolve({ status: 'available', goals: [view({ family: 'research' })] });
    await read;
    expect(store.getState().snapshots[enhancedRuntimeScopeKey(activity)]?.refs).toEqual([refKey]);
    expect(enhancedRuntimeScopeKey(activity)).not.toBe(
      enhancedRuntimeScopeKey({
        kind: 'session',
        projectPath: '/work',
        sessionId: 'activity-1',
      }),
    );
    await store.getState().control(ref, 'continue', { decisions: 2 });
    expect(api.continueGoal).toHaveBeenCalledExactlyOnceWith({
      ref,
      actionId: 'activity-continue',
      expectedRevision: 2,
      additionalBudget: { decisions: 2 },
    });
    expect(api.listGoals).toHaveBeenCalledExactlyOnceWith({ operation });
  });
  it('isolates activity reads by project and drops a late activity response after reset', async () => {
    const store = createEnhancedGenerationRuntimeStore(api);
    const waiting = deferred<EnhancedRuntimeListResult>();
    api.resolveGoals.mockReturnValueOnce(waiting.promise);
    const old = store.getState().refresh(activity);
    store.getState().reset();
    const other: EnhancedRuntimeScope = { ...activity, projectPath: '/other' };
    api.resolveGoals.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'mapping-unavailable',
    });
    await store.getState().refresh(other);
    waiting.resolve({ status: 'available', goals: [view()] });
    await old;
    expect(store.getState().entries).toEqual({});
    expect(store.getState().snapshots).toEqual({
      [enhancedRuntimeScopeKey(other)]: {
        status: 'unavailable',
        reason: 'mapping-unavailable',
        refs: [],
      },
    });
    expect(api.resolveGoals).toHaveBeenLastCalledWith({
      projectPath: '/other',
      activityId: 'activity-1',
    });
    expect(api.continueGoal).not.toHaveBeenCalled();
    expect(api.cancelGoal).not.toHaveBeenCalled();
  });
});

describe('enhanced runtime display store and explicit author controls', () => {
  it('resolves only a real business scope, coalesces reads and never automatically continues', async () => {
    const pending = deferred<EnhancedRuntimeListResult>();
    api.resolveGoals.mockReturnValueOnce(pending.promise);
    const store = createEnhancedGenerationRuntimeStore(api);
    const first = store.getState().refresh(scope),
      second = store.getState().refresh(scope);
    expect(first).toBe(second);
    expect(api.resolveGoals).toHaveBeenCalledExactlyOnceWith({
      projectPath: '/work',
      sessionId: 'business-parent',
    });
    pending.resolve({ status: 'available', goals: [view()] });
    await first;
    expect(store.getState().snapshots[key]).toEqual({ status: 'available', refs: [refKey] });
    expect(store.getState().entries[refKey]?.ratings).toMatchObject({
      candidateSummaries: [{ status: 'unknown' }],
    });
    expect(api.continueGoal).not.toHaveBeenCalled();
    expect(api.cancelGoal).not.toHaveBeenCalled();
  });
  it('uses the latest host revision and a fresh action id with only explicit TOTAL cap additions', async () => {
    const store = createEnhancedGenerationRuntimeStore(api, () => 'click-id');
    await store.getState().refresh(scope);
    api.listGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [view({ revision: 3, stage: 'normal', running: true, canContinue: false })],
    });
    await store
      .getState()
      .control(ref, 'continue', { decisions: 3, moneyMicros: { USD: 40, CNY: 10 } });
    expect(api.continueGoal).toHaveBeenCalledExactlyOnceWith({
      ref,
      actionId: 'click-id',
      expectedRevision: 2,
      additionalBudget: { decisions: 3, moneyMicros: { USD: 40, CNY: 10 } },
    });
    expect(store.getState().entries[refKey]?.goal.running).toBe(true);
    await expect(store.getState().control(ref, 'continue')).rejects.toThrow('control-unavailable');
  });
  it('cannot resurrect a cancelled goal from a late read or a later stale refresh', async () => {
    const store = createEnhancedGenerationRuntimeStore(api);
    await store.getState().refresh(scope);
    const waiting = deferred<EnhancedRuntimeListResult>();
    api.resolveGoals.mockReturnValueOnce(waiting.promise);
    const old = store.getState().refresh(scope);
    await store.getState().control(ref, 'cancel');
    waiting.resolve({ status: 'available', goals: [view()] });
    await old;
    expect(store.getState().entries[refKey]?.goal.stage).toBe('cancelled');
    await store.getState().refresh(scope);
    expect(store.getState().entries[refKey]?.goal.stage).toBe('cancelled');
    await expect(store.getState().control(ref, 'continue')).rejects.toThrow('control-unavailable');
    expect(api.cancelGoal).toHaveBeenCalledTimes(1);
    expect(api.continueGoal).not.toHaveBeenCalled();
  });
  it('can cancel during a long Continue using the current host revision and ignores its late response', async () => {
    const store = createEnhancedGenerationRuntimeStore(api);
    await store.getState().refresh(scope);
    const running = deferred<{ status: 'available'; goal: EnhancedRuntimeGoal }>();
    api.continueGoal.mockReturnValueOnce(running.promise);
    const continuation = store.getState().control(ref, 'continue');
    expect(store.getState().entries[refKey]?.busy).toBe('continue');
    api.readGoal.mockResolvedValueOnce({
      status: 'available',
      goal: view({ revision: 5, stage: 'tvd', running: true, canContinue: false }),
    });
    api.cancelGoal.mockResolvedValueOnce({
      status: 'available',
      goal: view({ revision: 6, stage: 'cancelled', canContinue: false }),
    });
    await store.getState().control(ref, 'cancel');
    expect(api.cancelGoal).toHaveBeenCalledWith(
      expect.objectContaining({ ref, expectedRevision: 5 }),
    );
    running.resolve({
      status: 'available',
      goal: view({ revision: 7, stage: 'normal', canContinue: false }),
    });
    await continuation;
    expect(store.getState().entries[refKey]?.goal.stage).toBe('cancelled');
    expect(store.getState().entries[refKey]?.busy).toBeNull();
  });
  it('does not latch a false canContinue while the native paused qualification changes', async () => {
    const store = createEnhancedGenerationRuntimeStore(api);
    api.resolveGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [view({ canContinue: false })],
    });
    await store.getState().refresh(scope);
    expect(store.getState().entries[refKey]?.goal.canContinue).toBe(false);
    await store.getState().refresh(scope);
    expect(store.getState().entries[refKey]?.goal.canContinue).toBe(true);
  });
  it('drops pending reads and controls across project reset without exposing old data in the new project', async () => {
    const store = createEnhancedGenerationRuntimeStore(api);
    const waiting = deferred<EnhancedRuntimeListResult>();
    api.resolveGoals.mockReturnValueOnce(waiting.promise);
    const read = store.getState().refresh(scope);
    store.getState().reset();
    waiting.resolve({ status: 'available', goals: [view()] });
    await read;
    expect(store.getState().entries).toEqual({});
    await store.getState().refresh(scope);
    const control = deferred<{ status: 'available'; goal: EnhancedRuntimeGoal }>();
    api.continueGoal.mockReturnValueOnce(control.promise);
    const running = store.getState().control(ref, 'continue');
    store.getState().reset();
    control.resolve({ status: 'available', goal: view({ revision: 3 }) });
    await running;
    expect(store.getState().snapshots).toEqual({});
    expect(store.getState().entries).toEqual({});
    useEnhancedGenerationRuntimeStore.setState({
      entries: { [refKey]: { goal: view(), busy: null } },
    });
    runProjectResets();
    expect(useEnhancedGenerationRuntimeStore.getState().entries).toEqual({});
  });
  it('keeps missing mappings, read failures and failed classification distinct from an empty successful rating', async () => {
    const store = createEnhancedGenerationRuntimeStore(api);
    api.resolveGoals.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'mapping-unavailable',
    });
    await store.getState().refresh(scope);
    expect(store.getState().snapshots[key]).toMatchObject({
      status: 'unavailable',
      reason: 'mapping-unavailable',
    });
    api.resolveGoals.mockRejectedValueOnce(new Error('PRIVATE'));
    await store.getState().refresh(scope);
    expect(store.getState().snapshots[key]).toEqual({
      status: 'error',
      error: 'read-failed',
      refs: [],
    });
    api.readContentRatings.mockRejectedValueOnce(new Error('PRIVATE'));
    await store.getState().refresh(scope);
    expect(store.getState().entries[refKey]).toMatchObject({ error: 'ratings-failed' });
    expect(store.getState().entries[refKey]?.ratings).toBeUndefined();
    expect(JSON.stringify(store.getState())).not.toContain('PRIVATE');
  });
  it('retries once after a short backoff on transient project-association-changed without flashing error', async () => {
    vi.useFakeTimers();
    try {
      const store = createEnhancedGenerationRuntimeStore(api);
      api.resolveGoals
        .mockRejectedValueOnce(
          new Error(
            "Error invoking remote method 'enhanced-generation-runtime:resolve-goals': Error: native IPC: project-association-changed",
          ),
        )
        .mockResolvedValueOnce({ status: 'available', goals: [] });

      const pending = store
        .getState()
        .refresh({ kind: 'session', projectPath: '/work', sessionId: '*' });
      await vi.advanceTimersByTimeAsync(150);
      await pending;

      expect(api.resolveGoals).toHaveBeenCalledTimes(2);
      expect(
        store.getState().snapshots[
          enhancedRuntimeScopeKey({ kind: 'session', projectPath: '/work', sessionId: '*' })
        ],
      ).toEqual({
        status: 'available',
        refs: [],
      });

      // Second consecutive failure must surface read-failed (bounded to 1 retry)
      api.resolveGoals
        .mockRejectedValueOnce(new Error('native IPC: project-association-changed'))
        .mockRejectedValueOnce(new Error('native IPC: project-association-changed'));
      const failing = store
        .getState()
        .refresh({ kind: 'session', projectPath: '/work', sessionId: '*' });
      await vi.advanceTimersByTimeAsync(150);
      await failing;
      expect(api.resolveGoals).toHaveBeenCalledTimes(4);
      expect(
        store.getState().snapshots[
          enhancedRuntimeScopeKey({ kind: 'session', projectPath: '/work', sessionId: '*' })
        ],
      ).toEqual({
        status: 'error',
        error: 'read-failed',
        refs: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it('rejects duplicate controls and invalid additions, with no retries after a lost control response', async () => {
    const store = createEnhancedGenerationRuntimeStore(api);
    await store.getState().refresh(scope);
    await expect(store.getState().control(ref, 'continue', { decisions: 0 })).rejects.toThrow();
    expect(api.continueGoal).not.toHaveBeenCalled();
    const waiting = deferred<{ status: 'available'; goal: EnhancedRuntimeGoal }>();
    api.cancelGoal.mockReturnValueOnce(waiting.promise);
    const cancel = store.getState().control(ref, 'cancel');
    await expect(store.getState().control(ref, 'cancel')).rejects.toThrow('control-unavailable');
    waiting.resolve({
      status: 'available',
      goal: view({ revision: 3, stage: 'cancelled', canContinue: false }),
    });
    await cancel;
    expect(api.cancelGoal).toHaveBeenCalledTimes(1);
    const other = createEnhancedGenerationRuntimeStore(api);
    await other.getState().refresh(scope);
    api.continueGoal.mockRejectedValueOnce(new Error('PRIVATE lost transport'));
    await expect(other.getState().control(ref, 'continue')).rejects.toThrow(
      /^enhanced-generation:control-failed$/,
    );
    expect(api.continueGoal).toHaveBeenCalledTimes(1);
    expect(api.listGoals).toHaveBeenCalled();
  });
});
describe('control failure visibility', () => {
  it.each([
    ['continue', 'control-failed'],
    ['continue', 'control-refused'],
    ['cancel', 'control-failed'],
    ['cancel', 'control-refused'],
  ] as const)(
    'retains %s %s through reconciliation and polling until the next author action',
    async (action, failure) => {
      const store = createEnhancedGenerationRuntimeStore(api);
      await store.getState().refresh(scope);
      const command = action === 'continue' ? api.continueGoal : api.cancelGoal;
      if (failure === 'control-failed')
        command.mockRejectedValueOnce(new Error('PRIVATE provider body'));
      else command.mockResolvedValueOnce({ status: 'unavailable', reason: 'control-refused' });
      // Reconciliation can observe a newer revision even when the action reply
      // was lost. That read does not erase the author's failed control result.
      const reconciled = view({ revision: 3 });
      api.listGoals.mockResolvedValue({ status: 'available', goals: [reconciled] });
      await expect(store.getState().control(ref, action)).rejects.toThrow(
        `enhanced-generation:${failure}`,
      );
      expect(command).toHaveBeenCalledTimes(1);
      expect(store.getState().entries[refKey]).toMatchObject({
        goal: reconciled,
        busy: null,
        error: failure,
      });

      api.resolveGoals.mockResolvedValue({ status: 'available', goals: [reconciled] });
      await store.getState().refresh(scope);
      expect(store.getState().entries[refKey]?.error).toBe(failure);
      api.readContentRatings.mockRejectedValueOnce(new Error('PRIVATE rating body'));
      await store.getState().refresh(scope);
      expect(store.getState().entries[refKey]?.error).toBe(failure);
      expect(JSON.stringify(store.getState())).not.toContain('PRIVATE');

      const resumed = view({ revision: 4, stage: 'normal', running: true, canContinue: false });
      api.continueGoal.mockResolvedValueOnce({ status: 'available', goal: resumed });
      api.listGoals.mockResolvedValueOnce({ status: 'available', goals: [resumed] });
      await store.getState().control(ref, 'continue');
      expect(store.getState().entries[refKey]).toMatchObject({ goal: resumed, busy: null });
      expect(store.getState().entries[refKey]?.error).toBeUndefined();
    },
  );
});

describe('completed original workflow continuation', () => {
  const chapter = (changes: Partial<EnhancedRuntimeGoal> = {}) =>
    view({
      completed: true,
      publication: 'confirmed',
      originalWorkflowPending: true,
      canContinue: true,
      revision: 5,
      ...changes,
    });

  it.each(['write', 'revise', 'research'] as const)(
    'continues only the host-qualified original %s workflow with the same ref and revision',
    async (family) => {
      const pending = chapter({ family });
      const finished = chapter({
        family,
        revision: 6,
        originalWorkflowPending: false,
        canContinue: false,
      });
      api.resolveGoals.mockResolvedValueOnce({ status: 'available', goals: [pending] });
      api.continueGoal.mockResolvedValueOnce({ status: 'available', goal: finished });
      api.listGoals.mockResolvedValueOnce({ status: 'available', goals: [finished] });
      const store = createEnhancedGenerationRuntimeStore(api, () => 'resume-original-e');
      await store.getState().refresh(scope);
      await store.getState().control(ref, 'continue');
      expect(api.continueGoal).toHaveBeenCalledExactlyOnceWith({
        ref,
        actionId: 'resume-original-e',
        expectedRevision: 5,
      });
      expect(store.getState().entries[refKey]?.goal).toEqual(finished);
      expect(store.getState().snapshots[key]?.refs).toEqual([refKey]);
      expect(api.readGoal).not.toHaveBeenCalled();
      expect(api.cancelGoal).not.toHaveBeenCalled();
      await expect(store.getState().control(ref, 'continue')).rejects.toThrow(
        'control-unavailable',
      );
      expect(api.continueGoal).toHaveBeenCalledTimes(1);
    },
  );

  const blocked: [string, Partial<EnhancedRuntimeGoal>][] = [
    ['missing workflow flag', { originalWorkflowPending: undefined }],
    ['false workflow flag', { originalWorkflowPending: false }],
    ['host disallows continuation', { canContinue: false }],
    ['pending publication', { publication: 'pending' }],
    ['dispatching publication', { publication: 'dispatching' }],
    ['unknown publication', { publication: 'unknown' }],
    ['world extraction', { family: 'world-extraction' }],
    ['setting summary', { family: 'setting-summary' }],
    ['chat', { family: 'chat' }],
    ['cancelled goal', { stage: 'cancelled' }],
  ];
  it('keeps completed research continuation host-qualified and Cancel forbidden', async () => {
    for (const changes of [
      { originalWorkflowPending: undefined },
      { originalWorkflowPending: false },
      { canContinue: false },
      { publication: 'unknown' as const },
      { stage: 'cancelled' as const },
    ]) {
      api.resolveGoals.mockResolvedValueOnce({
        status: 'available',
        goals: [chapter({ family: 'research', ...changes })],
      });
      const store = createEnhancedGenerationRuntimeStore(api);
      await store.getState().refresh(scope);
      await expect(store.getState().control(ref, 'continue')).rejects.toThrow(
        'control-unavailable',
      );
    }
    api.resolveGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [chapter({ family: 'research' })],
    });
    const store = createEnhancedGenerationRuntimeStore(api);
    await store.getState().refresh(scope);
    await expect(store.getState().control(ref, 'cancel')).rejects.toThrow('control-unavailable');
    expect(api.continueGoal).not.toHaveBeenCalled();
    expect(api.cancelGoal).not.toHaveBeenCalled();
  });
  it.each(blocked)('rejects completed continuation for %s', async (_label, changes) => {
    api.resolveGoals.mockResolvedValueOnce({ status: 'available', goals: [chapter(changes)] });
    const store = createEnhancedGenerationRuntimeStore(api);
    await store.getState().refresh(scope);
    await expect(store.getState().control(ref, 'continue')).rejects.toThrow('control-unavailable');
    expect(store.getState().entries[refKey]?.goal.completed).toBe(true);
    expect(api.continueGoal).not.toHaveBeenCalled();
    expect(api.cancelGoal).not.toHaveBeenCalled();
  });

  it('keeps completed Cancel forbidden while idle and while the original workflow Continue is awaiting its response', async () => {
    api.resolveGoals.mockResolvedValueOnce({ status: 'available', goals: [chapter()] });
    const store = createEnhancedGenerationRuntimeStore(api);
    await store.getState().refresh(scope);
    await expect(store.getState().control(ref, 'cancel')).rejects.toThrow('control-unavailable');
    const response = deferred<{ status: 'available'; goal: EnhancedRuntimeGoal }>();
    api.continueGoal.mockReturnValueOnce(response.promise);
    const continuation = store.getState().control(ref, 'continue');
    await expect(store.getState().control(ref, 'cancel')).rejects.toThrow('control-unavailable');
    expect(store.getState().entries[refKey]).toMatchObject({
      busy: 'continue',
      goal: { completed: true },
    });
    expect(api.readGoal).not.toHaveBeenCalled();
    expect(api.cancelGoal).not.toHaveBeenCalled();
    const finished = chapter({ revision: 6, originalWorkflowPending: false, canContinue: false });
    api.listGoals.mockResolvedValueOnce({ status: 'available', goals: [finished] });
    response.resolve({ status: 'available', goal: finished });
    await continuation;
    expect(store.getState().entries[refKey]).toMatchObject({ busy: null, goal: finished });
  });

  it('accepts a later host qualification without latching the earlier completed rejection', async () => {
    api.resolveGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [chapter({ originalWorkflowPending: false, canContinue: false })],
    });
    const store = createEnhancedGenerationRuntimeStore(api, () => 'new-qualification');
    await store.getState().refresh(scope);
    await expect(store.getState().control(ref, 'continue')).rejects.toThrow('control-unavailable');
    api.resolveGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [chapter({ revision: 6 })],
    });
    await store.getState().refresh(scope);
    const finished = chapter({ revision: 7, originalWorkflowPending: false, canContinue: false });
    api.continueGoal.mockResolvedValueOnce({ status: 'available', goal: finished });
    api.listGoals.mockResolvedValueOnce({ status: 'available', goals: [finished] });
    await store.getState().control(ref, 'continue');
    expect(api.continueGoal).toHaveBeenCalledExactlyOnceWith({
      ref,
      actionId: 'new-qualification',
      expectedRevision: 6,
    });
    expect(store.getState().entries[refKey]?.goal.completed).toBe(true);
  });

  it('drops an original workflow response and its cleanup after project reset', async () => {
    api.resolveGoals.mockResolvedValueOnce({ status: 'available', goals: [chapter()] });
    const store = createEnhancedGenerationRuntimeStore(api);
    await store.getState().refresh(scope);
    const response = deferred<{ status: 'available'; goal: EnhancedRuntimeGoal }>();
    api.continueGoal.mockReturnValueOnce(response.promise);
    const continuation = store.getState().control(ref, 'continue');
    store.getState().reset();
    response.resolve({
      status: 'available',
      goal: chapter({ revision: 6, originalWorkflowPending: false, canContinue: false }),
    });
    await continuation;
    expect(store.getState().entries).toEqual({});
    expect(store.getState().snapshots).toEqual({});
    expect(api.listGoals).not.toHaveBeenCalled();
  });
});

it('hook polls active running scope sequentially and stops polling on unmount', async () => {
  vi.useFakeTimers();
  try {
    api.resolveGoals.mockResolvedValue({
      status: 'available',
      goals: [view({ running: true, stage: 'normal' })],
    });
    const hook = renderHook(() => useEnhancedGenerationRuntime(scope));
    await act(async () => {
      await Promise.resolve();
    });
    expect(hook.result.current.status).toBe('available');
    expect(hook.result.current.goals[0]?.goal.ref).toEqual(ref);
    expect(api.continueGoal).not.toHaveBeenCalled();
    expect(api.cancelGoal).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(api.resolveGoals).toHaveBeenCalledTimes(2);
    hook.unmount();
    await vi.advanceTimersByTimeAsync(4000);
    expect(api.resolveGoals).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
