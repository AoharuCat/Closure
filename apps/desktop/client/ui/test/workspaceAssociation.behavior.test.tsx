// Native activity hydration must wait for the sender/project watch acknowledgement;
// a late acknowledgement from an earlier A → B → A mount must not release the latest gate.
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

const { autoSave } = vi.hoisted(() => ({ autoSave: vi.fn() }));
vi.mock('../src/shared/hooks/useAutoSave', () => ({ useAutoSave: autoSave }));
vi.mock('../src/features/side-nav/SideNav', () => ({ SideNav: () => null }));
vi.mock('../src/features/status-bar/StatusBar', () => ({ StatusBar: () => null }));
vi.mock('../src/features/overview/OverviewPage', () => ({ OverviewPage: () => null }));
vi.mock('../src/features/agent-panel/AgentPanel', () => ({
  AgentPanel: function ActivityConsumer() {
    const projectPath = useAppStore((s) => s.currentProject?.path);
    useEffect(() => {
      if (projectPath) void window.closureDesktop?.research?.activityList(projectPath);
    }, [projectPath]);
    return <div data-testid="activity-consumer" />;
  },
}));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function selectProject(path: string, name = path) {
  useAppStore.setState({ currentProject: { projectId: path, path, name, type: 'novel' } });
}

describe('workspace project association acknowledgement', () => {
  let acknowledgements: ReturnType<typeof deferred>[];
  let watchProject: ReturnType<typeof vi.fn>;
  let unwatchProject: ReturnType<typeof vi.fn>;
  let list: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    acknowledgements = [];
    autoSave.mockClear();
    watchProject = vi.fn(() => {
      const acknowledgement = deferred();
      acknowledgements.push(acknowledgement);
      return acknowledgement.promise;
    });
    unwatchProject = vi.fn(async () => {});
    list = vi.fn(async () => ({ activities: [] }));
    window.closureDesktop = {
      project: { watchProject, unwatchProject },
      research: { activityList: list },
      observability: { writeLog: vi.fn(async () => {}) },
    } as unknown as NonNullable<Window['closureDesktop']>;
    useAppStore.setState({
      currentProject: null,
      resolvedLocale: 'en-US',
      activePage: 'overview',
      projectTreeOpen: false,
      bottomPanelOpen: false,
      agentPanelOpen: true,
      agentExpanded: false,
      mainView: 'page',
      openFiles: [],
      splitDirection: 'none',
    });
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ currentProject: null });
    delete window.closureDesktop;
  });

  it('keeps the no-project layout available without starting a watcher', async () => {
    render(<WorkspaceLayout />);
    expect(await screen.findByTestId('activity-consumer')).toBeInTheDocument();
    expect(autoSave).toHaveBeenCalled();
    expect(watchProject).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('mounts workspace consumers and autosave only after the watch promise resolves', async () => {
    selectProject('/project-a');
    const view = render(<WorkspaceLayout />);
    await waitFor(() => expect(watchProject).toHaveBeenCalledExactlyOnceWith('/project-a'));
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('activity-consumer')).not.toBeInTheDocument();
    expect(autoSave).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();

    await act(async () => {
      acknowledgements[0].resolve();
    });
    expect(screen.getByTestId('activity-consumer')).toBeInTheDocument();
    expect(autoSave).toHaveBeenCalled();
    expect(list).toHaveBeenCalledExactlyOnceWith('/project-a');
    expect(unwatchProject).not.toHaveBeenCalled();
    view.unmount();
    await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));
  });

  it('shows a rejected acknowledgement and retries with a fresh watched scope', async () => {
    selectProject('/project-a');
    const view = render(<WorkspaceLayout />);
    await waitFor(() => expect(acknowledgements.length).toBe(1));
    await act(async () => {
      acknowledgements[0].reject(new Error('watch failed'));
    });
    expect(screen.getByText('watch failed')).toBeInTheDocument();
    expect(autoSave).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));

    fireEvent.click(
      screen.getByRole('button', { name: translate('en-US', 'errorBoundary.tryAgain') }),
    );
    await waitFor(() => expect(watchProject).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('activity-consumer')).not.toBeInTheDocument();
    await act(async () => {
      acknowledgements[1].resolve();
    });
    expect(screen.getByTestId('activity-consumer')).toBeInTheDocument();
    expect(list).toHaveBeenCalledExactlyOnceWith('/project-a');
    view.unmount();
    await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(2));
  });

  it('does not release the latest A scope or unwatch it when prior A/B promises settle', async () => {
    selectProject('/project-a');
    const view = render(<WorkspaceLayout />);
    await waitFor(() => expect(watchProject).toHaveBeenCalledTimes(1));
    act(() => {
      selectProject('/project-b');
    });
    act(() => {
      selectProject('/project-a');
    });

    // Serialized shell transition skips superseded B while A1 is still in flight, then runs latest A.
    await act(async () => {
      acknowledgements[0].resolve();
    });
    await waitFor(() => expect(acknowledgements.length).toBeGreaterThanOrEqual(2));
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('activity-consumer')).not.toBeInTheDocument();
    expect(autoSave).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();

    const latestAck = acknowledgements[acknowledgements.length - 1]!;
    await act(async () => {
      latestAck.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('activity-consumer')).toBeInTheDocument());
    expect(list).toHaveBeenCalledExactlyOnceWith('/project-a');
    const unwatchesBeforeUnmount = unwatchProject.mock.calls.length;
    view.unmount();
    await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(unwatchesBeforeUnmount + 1));
  });

  it('preserves the watched scope and mounted children when the same project is renamed', async () => {
    selectProject('/project-a', 'Before');
    render(<WorkspaceLayout />);
    await waitFor(() => expect(acknowledgements.length).toBe(1));
    await act(async () => {
      acknowledgements[0].resolve();
    });
    const consumer = screen.getByTestId('activity-consumer');
    act(() => {
      selectProject('/project-a', 'After');
    });
    expect(screen.getByTestId('activity-consumer')).toBe(consumer);
    expect(watchProject).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(unwatchProject).not.toHaveBeenCalled();
  });
});
