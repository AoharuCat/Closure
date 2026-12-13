import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProjectEpochGuard,
  createProjectResource,
  getDocumentVisibilityListenerCount,
  subscribeDocumentVisibility,
  useProjectResource,
  useProjectSurfaceVisibility,
} from '../src/shared/hooks/createProjectResource';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { useAppStore } from '../src/shared/store/appStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('subscribeDocumentVisibility deduplication', () => {
  it('registers at most one DOM visibilitychange listener across N subscribers and detaches on last unsubscribe', () => {
    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();

    const unsubA = subscribeDocumentVisibility(a);
    const unsubB = subscribeDocumentVisibility(b);
    const unsubC = subscribeDocumentVisibility(c);
    expect(getDocumentVisibilityListenerCount()).toBe(3);
    expect(addSpy.mock.calls.filter(([evt]) => evt === 'visibilitychange')).toHaveLength(1);

    document.dispatchEvent(new Event('visibilitychange'));
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(c).toHaveBeenCalledTimes(1);

    unsubA();
    unsubB();
    expect(removeSpy.mock.calls.filter(([evt]) => evt === 'visibilitychange')).toHaveLength(0);
    unsubC();
    expect(getDocumentVisibilityListenerCount()).toBe(0);
    expect(removeSpy.mock.calls.filter(([evt]) => evt === 'visibilitychange')).toHaveLength(1);
  });
});

describe('createProjectEpochGuard', () => {
  it('invalidates in-flight tokens on channel supersede, project change, and registerProjectReset', () => {
    let project: { path: string; projectId: string } | null = { path: '/proj-a', projectId: 'a' };
    const onReset = vi.fn();
    const guard = createProjectEpochGuard({ getProject: () => project, onReset });

    const r1 = guard.begin('list');
    const r2 = guard.begin('list');
    const d1 = guard.begin('detail');
    expect(r1.isCurrent()).toBe(false);
    expect(r1.isSameScope()).toBe(true);
    expect(r2.isCurrent()).toBe(true);
    expect(d1.isCurrent()).toBe(true);

    // Switching project invalidates same-scope check even before reset.
    project = { path: '/proj-b', projectId: 'b' };
    expect(r2.isCurrent()).toBe(false);
    expect(r2.isSameScope()).toBe(false);

    // Project reset bumps epoch and fires onReset.
    const beforeEpoch = guard.epoch;
    runProjectResets();
    expect(guard.epoch).toBe(beforeEpoch + 1);
    expect(onReset).toHaveBeenCalledOnce();
  });
});

describe('createProjectResource & useProjectResource', () => {
  it('drops stale responses on projectPath switch and supports refreshOnVisible', async () => {
    const reqA = deferred<string>();
    const reqB = deferred<string>();
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn(
      ({ projectPath, signal }: { projectPath: string; epoch: number; signal: AbortSignal }) => {
        signals.push(signal);
        if (projectPath === '/proj-a') return reqA.promise;
        return reqB.promise;
      },
    );
    const useTestResource = createProjectResource({ fetcher, refreshOnVisible: true });

    function Probe({ projectPath, epoch = 0 }: { projectPath: string | null; epoch?: number }) {
      const res = useTestResource(projectPath, { projectOpenEpoch: epoch });
      return (
        <div data-testid="res" data-loading={String(res.loading)}>
          {res.data ?? 'empty'}
        </div>
      );
    }

    const { getByTestId, rerender } = render(<Probe projectPath="/proj-a" />);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Switch project while A is still in flight -> A is aborted & ignored.
    rerender(<Probe projectPath="/proj-b" />);
    expect(signals[0]?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);

    await act(async () => {
      reqA.resolve('stale-a');
      await Promise.resolve();
    });
    expect(getByTestId('res').textContent).toBe('empty');

    await act(async () => {
      reqB.resolve('fresh-b');
      await Promise.resolve();
    });
    await waitFor(() => expect(getByTestId('res').textContent).toBe('fresh-b'));

    // Document becoming visible triggers reload via shared visibility listener.
    fetcher.mockResolvedValueOnce('reloaded-b');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    await waitFor(() => expect(getByTestId('res').textContent).toBe('reloaded-b'));
  });

  it('useProjectResource clears state and increments epoch on projectOpenEpoch change', async () => {
    const fetcher = vi.fn(
      async ({ projectPath, epoch }: { projectPath: string; epoch: number }) =>
        `${projectPath}#${epoch}`,
    );
    function Probe({ openEpoch }: { openEpoch: number }) {
      const res = useProjectResource({
        projectPath: '/proj-a',
        projectOpenEpoch: openEpoch,
        fetcher,
      });
      return <div data-testid="out">{res.data ?? ''}</div>;
    }
    const { getByTestId, rerender } = render(<Probe openEpoch={1} />);
    await waitFor(() => expect(getByTestId('out').textContent).toBe('/proj-a#1'));

    rerender(<Probe openEpoch={2} />);
    await waitFor(() => expect(getByTestId('out').textContent).toBe('/proj-a#3'));
  });
});

describe('useProjectSurfaceVisibility', () => {
  it('emits edge transitions, project-switch cleanup, and unmount cleanup without spurious calls', () => {
    const onWorld = vi.fn();
    const onMaterials = vi.fn();

    function Host({
      world,
      materials,
      projectKey,
      epoch,
    }: {
      world: boolean;
      materials: boolean;
      projectKey: string | null;
      epoch: number;
    }) {
      useProjectSurfaceVisibility(
        [
          { key: 'world', visible: world, onVisibility: onWorld, projectScoped: false },
          { key: 'materials', visible: materials, onVisibility: onMaterials },
        ],
        projectKey,
        epoch,
      );
      return null;
    }

    const { rerender, unmount } = render(
      <Host world={false} materials={true} projectKey="/a" epoch={1} />,
    );
    expect(onWorld).toHaveBeenCalledTimes(1);
    expect(onWorld).toHaveBeenLastCalledWith(false);
    expect(onMaterials).toHaveBeenCalledTimes(1);
    expect(onMaterials).toHaveBeenLastCalledWith(true);

    // Switching project resets materials (false -> true) without touching global world surface.
    rerender(<Host world={false} materials={true} projectKey="/b" epoch={2} />);
    expect(onWorld).toHaveBeenCalledTimes(1);
    expect(onMaterials.mock.calls).toEqual([[true], [false], [true]]);

    // Unmount notifies false for visible project-scoped surface only.
    unmount();
    expect(onWorld).toHaveBeenCalledTimes(1);
    expect(onMaterials.mock.calls).toEqual([[true], [false], [true], [false]]);
  });
});

describe('StatusBar event-driven git refresh (zero 30s polling)', () => {
  it('refreshes on mount, focus, visibility, and save without steady-state 30s interval polling', async () => {
    vi.useFakeTimers();
    const prevState = useAppStore.getState();
    const scheduleGitStatusRefresh = vi.fn();
    try {
      useAppStore.setState({
        currentProject: {
          projectId: 'p1',
          name: 'Novel',
          path: 'C:/novel',
          createdAt: '2026-01-01',
          updatedAt: '2026-01-01',
        },
        saveStatus: 'idle',
        lastSavedAt: null,
        scheduleGitStatusRefresh,
      });

      render(<StatusBar />);
      expect(scheduleGitStatusRefresh).toHaveBeenCalledTimes(1);
      expect(scheduleGitStatusRefresh).toHaveBeenLastCalledWith(500);

      // Advancing 2 minutes idle MUST NOT trigger any periodic polling.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(scheduleGitStatusRefresh).toHaveBeenCalledTimes(1);

      // Window focus triggers refresh.
      window.dispatchEvent(new Event('focus'));
      expect(scheduleGitStatusRefresh).toHaveBeenCalledTimes(2);

      // Document visibility return triggers refresh.
      document.dispatchEvent(new Event('visibilitychange'));
      expect(scheduleGitStatusRefresh).toHaveBeenCalledTimes(3);

      // Save completion event triggers refresh.
      act(() => {
        useAppStore.setState({ saveStatus: 'saved', lastSavedAt: Date.now() });
      });
      expect(scheduleGitStatusRefresh).toHaveBeenCalledTimes(4);
    } finally {
      useAppStore.setState({
        currentProject: prevState.currentProject,
        saveStatus: prevState.saveStatus,
        lastSavedAt: prevState.lastSavedAt,
        scheduleGitStatusRefresh: prevState.scheduleGitStatusRefresh,
      });
      vi.useRealTimers();
    }
  });
});
