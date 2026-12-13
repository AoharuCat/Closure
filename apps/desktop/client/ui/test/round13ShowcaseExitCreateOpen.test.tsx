import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewProjectDialog } from '../src/shared/components/NewProjectDialog';
import { useOpenProject } from '../src/shared/hooks/useOpenProject';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import {
  associateWorkspaceProject,
  releaseScopeMountDeferred,
  retainScopeMount,
} from '../src/shared/store/projectSubscription';
import { clearLastProject } from '../src/shared/store/workspaceSession';
import { useTourStore } from '../src/features/tour/tourStore';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SANDBOX_PROJECT = {
  projectId: '00000',
  name: '魔法少女米浴',
  path: 'C:/Showcase/00000-magical-girl',
  type: 'novel' as const,
  isSandboxShowcase: true,
};

describe('Round 13 P1 #1 (UI): 00000 showcase sandbox exit & unwatch ordering before create/open/switch', () => {
  const initialAppState = useAppStore.getState();

  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    localStorage.clear();
    clearLastProject();
    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });
    useTourStore.setState({
      active: false,
      stepIndex: 0,
      busy: false,
      sandboxReplayData: null,
    });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: null,
      newProjectDialogOpen: false,
    } as never);
  });

  afterEach(async () => {
    cleanup();
    delete document.documentElement.dataset.motion;
    clearLastProject();
    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });
    // Ensure teardown unwatch mocks never block subsequent tests' lifecycle queue.
    const desktop = (
      window as unknown as { closureDesktop?: { project?: { unwatchProject?: unknown } } }
    ).closureDesktop;
    if (desktop?.project) {
      desktop.project.unwatchProject = vi.fn(async () => {});
    }
    useAppStore.setState(initialAppState, true);
    await Promise.resolve();
    vi.restoreAllMocks();
  });

  it('NewProjectDialog: cancelling keeps user in 00000; submitting awaits unwatchProject + closeShowcaseSandbox before any external write IPC', async () => {
    const events: string[] = [];
    let senderWatchedDir: string | null = SANDBOX_PROJECT.path;
    const assertNotBoundToSandbox = (channel: string) => {
      if (senderWatchedDir === SANDBOX_PROJECT.path) {
        throw new Error(`showcase-sandbox-readonly blocked ${channel}`);
      }
    };

    const unwatchGate = deferred<void>();
    const closeGate = deferred<{ ok: boolean }>();

    const unwatchProject = vi.fn(async () => {
      events.push('unwatch:start');
      await unwatchGate.promise;
      senderWatchedDir = null;
      events.push('unwatch:done');
    });
    const closeShowcaseSandbox = vi.fn(async () => {
      events.push('closeSandbox:start');
      await closeGate.promise;
      senderWatchedDir = null;
      events.push('closeSandbox:done');
      return { ok: true };
    });
    const createProjectDirectory = vi.fn(async (_parent: string, title: string) => {
      assertNotBoundToSandbox('project:create-directory');
      events.push('create-directory');
      return `C:/Books/${title}`;
    });
    const copyCoverImage = vi.fn(async (_src: string, _dir: string) => {
      assertNotBoundToSandbox('project:copy-cover-image');
      events.push('copy-cover-image');
      return 'cover.png';
    });
    const ensureProjectRegistration = vi.fn(async () => {
      assertNotBoundToSandbox('project:ensure-registration');
      events.push('ensure-registration');
      return { projectId: '00042' };
    });
    const saveProjectMeta = vi.fn(async () => {
      assertNotBoundToSandbox('project:save-meta');
      events.push('save-meta');
      return { ok: true };
    });
    const touchProjectRegistration = vi.fn(async () => {
      assertNotBoundToSandbox('project:touch-registration');
      events.push('touch-registration');
    });
    const initProjectContentModeConfig = vi.fn(async () => {
      assertNotBoundToSandbox('writing-rules:init-content-mode');
      events.push('init-content-mode');
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      system: { closeShowcaseSandbox },
      project: {
        watchProject: vi.fn(async () => {
          senderWatchedDir = SANDBOX_PROJECT.path;
        }),
        unwatchProject,
        pickProjectDirectory: vi.fn(async () => null),
        pickCoverImage: vi.fn(async () => 'C:/Images/hero.png'),
        createProjectDirectory,
        copyCoverImage,
        ensureProjectRegistration,
        saveProjectMeta,
        touchProjectRegistration,
        loadProjectDocument: vi.fn(async () => null),
      },
      fs: {
        readDirectory: vi.fn(async () => []),
        readFile: vi.fn(async () => null),
        wordCount: vi.fn(async () => 0),
      },
      assets: { listTasks: vi.fn(async () => []) },
    };

    // Enter 00000 and establish active watch association
    useAppStore.setState({
      currentProject: SANDBOX_PROJECT,
      initProjectContentModeConfig,
    } as never);
    retainScopeMount(useAppStore, SANDBOX_PROJECT.path);
    await associateWorkspaceProject(useAppStore, SANDBOX_PROJECT.path);

    const onClose = vi.fn();
    const { unmount } = render(<NewProjectDialog onClose={onClose} />);

    // 1. Opening and cancelling NewProjectDialog MUST NOT exit 00000 showcase!
    const cancelBtn = screen
      .getAllByRole('button', { name: '取消' })
      .find((btn) => btn.textContent?.trim() === '取消');
    expect(cancelBtn).toBeTruthy();
    await userEvent.click(cancelBtn!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().currentProject?.projectId).toBe('00000');
    expect(unwatchProject).not.toHaveBeenCalled();
    expect(closeShowcaseSandbox).not.toHaveBeenCalled();
    unmount();

    // 2. Re-open, pick cover, type name, and click Create -> must unwatch & close sandbox BEFORE any write IPC
    onClose.mockReset();
    try {
      render(<NewProjectDialog onClose={onClose} />);
      await userEvent.type(screen.getByPlaceholderText('项目名称'), '新书启航');
      await userEvent.click(screen.getByRole('button', { name: '选择封面图片' }));
      await userEvent.click(screen.getByRole('button', { name: '创建' }));

      await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));
      // Blocked on unwatchGate -> neither closeShowcaseSandbox nor createProjectDirectory has fired yet
      expect(closeShowcaseSandbox).not.toHaveBeenCalled();
      expect(createProjectDirectory).not.toHaveBeenCalled();

      // Simulate WorkspaceProjectScope unmounting when currentProject became null
      releaseScopeMountDeferred(useAppStore, SANDBOX_PROJECT.path);

      unwatchGate.resolve();
      await waitFor(() => expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1));
      // Still blocked on closeGate -> createProjectDirectory MUST wait for closeShowcaseSandbox!
      expect(createProjectDirectory).not.toHaveBeenCalled();

      closeGate.resolve({ ok: true });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

      expect(unwatchProject).toHaveBeenCalledTimes(1);
      expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        'unwatch:start',
        'unwatch:done',
        'closeSandbox:start',
        'closeSandbox:done',
        'create-directory',
        'copy-cover-image',
        'ensure-registration',
        'save-meta',
        'init-content-mode',
        'touch-registration',
      ]);
      expect(useAppStore.getState().currentProject).toMatchObject({
        projectId: '00042',
        name: '新书启航',
        path: 'C:/Books/新书启航',
      });
    } finally {
      unwatchGate.resolve();
      closeGate.resolve({ ok: true });
    }
  });

  it('useOpenProject: cancelling dir picker or init confirm stays in 00000; confirming awaits unwatch + closeShowcaseSandbox before ensure-registration / save-meta / touch-registration', async () => {
    const events: string[] = [];
    let senderWatchedDir: string | null = SANDBOX_PROJECT.path;
    const assertNotBoundToSandbox = (channel: string) => {
      if (senderWatchedDir === SANDBOX_PROJECT.path) {
        throw new Error(`showcase-sandbox-readonly blocked ${channel}`);
      }
    };

    const pickProjectDirectory = vi.fn<() => Promise<string | null>>();
    const loadProjectMeta = vi.fn();
    const unwatchGate = deferred<void>();
    const closeGate = deferred<{ ok: boolean }>();

    const unwatchProject = vi.fn(async () => {
      events.push('unwatch:start');
      await unwatchGate.promise;
      senderWatchedDir = null;
      events.push('unwatch:done');
    });
    const closeShowcaseSandbox = vi.fn(async () => {
      events.push('closeSandbox:start');
      await closeGate.promise;
      senderWatchedDir = null;
      events.push('closeSandbox:done');
      return { ok: true };
    });
    const ensureProjectRegistration = vi.fn(async () => {
      assertNotBoundToSandbox('project:ensure-registration');
      events.push('ensure-registration');
      return { projectId: '00077' };
    });
    const saveProjectMeta = vi.fn(async () => {
      assertNotBoundToSandbox('project:save-meta');
      events.push('save-meta');
      return { ok: true };
    });
    const ensureProjectDocument = vi.fn(async () => {
      assertNotBoundToSandbox('project:ensure-document');
      events.push('ensure-document');
    });
    const touchProjectRegistration = vi.fn(async () => {
      assertNotBoundToSandbox('project:touch-registration');
      events.push('touch-registration');
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      system: { closeShowcaseSandbox },
      project: {
        watchProject: vi.fn(async () => {
          senderWatchedDir = SANDBOX_PROJECT.path;
        }),
        unwatchProject,
        pickProjectDirectory,
        loadProjectMeta,
        ensureProjectRegistration,
        saveProjectMeta,
        ensureProjectDocument,
        touchProjectRegistration,
        loadProjectDocument: vi.fn(async () => null),
      },
      fs: {
        readDirectory: vi.fn(async () => []),
        readFile: vi.fn(async () => null),
        wordCount: vi.fn(async () => 0),
      },
      assets: { listTasks: vi.fn(async () => []) },
    };

    useAppStore.setState({ currentProject: SANDBOX_PROJECT } as never);
    await associateWorkspaceProject(useAppStore, SANDBOX_PROJECT.path);

    const { result } = renderHook(() => useOpenProject());

    // Case A: User cancels OS directory dialog -> stays in 00000
    pickProjectDirectory.mockResolvedValueOnce(null);
    await act(async () => {
      await result.current();
    });
    expect(useAppStore.getState().currentProject?.projectId).toBe('00000');
    expect(unwatchProject).not.toHaveBeenCalled();
    expect(closeShowcaseSandbox).not.toHaveBeenCalled();

    // Case B: User picks uninitialized dir without project.yaml and cancels confirm dialog -> stays in 00000
    pickProjectDirectory.mockResolvedValueOnce('C:/External/RawFolder');
    loadProjectMeta.mockResolvedValueOnce(null);
    let openPromise: Promise<void>;
    act(() => {
      openPromise = result.current();
    });
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    act(() => {
      useConfirmStore.getState().resolveConfirm(false);
    });
    await act(async () => {
      await openPromise!;
    });
    expect(useAppStore.getState().currentProject?.projectId).toBe('00000');
    expect(unwatchProject).not.toHaveBeenCalled();
    expect(closeShowcaseSandbox).not.toHaveBeenCalled();
    expect(ensureProjectRegistration).not.toHaveBeenCalled();

    // Case C: User picks uninitialized external dir and confirms -> awaits unwatch & closeSandbox before write IPCs
    pickProjectDirectory.mockResolvedValueOnce('C:/External/ConfirmedBook');
    loadProjectMeta.mockResolvedValueOnce(null);
    act(() => {
      openPromise = result.current();
    });
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    act(() => {
      useConfirmStore.getState().resolveConfirm(true, 'novel');
    });

    await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));
    expect(closeShowcaseSandbox).not.toHaveBeenCalled();
    expect(ensureProjectRegistration).not.toHaveBeenCalled();

    unwatchGate.resolve();
    await waitFor(() => expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1));
    expect(ensureProjectRegistration).not.toHaveBeenCalled();

    closeGate.resolve({ ok: true });
    await act(async () => {
      await openPromise!;
    });

    expect(unwatchProject).toHaveBeenCalledTimes(1);
    expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      'unwatch:start',
      'unwatch:done',
      'closeSandbox:start',
      'closeSandbox:done',
      'ensure-registration',
      'save-meta',
      'touch-registration',
    ]);
    expect(useAppStore.getState().currentProject).toMatchObject({
      projectId: '00077',
      path: 'C:/External/ConfirmedBook',
    });
  });

  it('projectSlice.openProject: switching directly from 00000 to a real project awaits unwatch + closeShowcaseSandbox before touchProjectRegistration (zero queueMicrotask race)', async () => {
    const events: string[] = [];
    const unwatchGate = deferred<void>();
    const closeGate = deferred<{ ok: boolean }>();

    const unwatchProject = vi.fn(async () => {
      events.push('unwatch:start');
      await unwatchGate.promise;
      events.push('unwatch:done');
    });
    const closeShowcaseSandbox = vi.fn(async () => {
      events.push('closeSandbox:start');
      await closeGate.promise;
      events.push('closeSandbox:done');
      return { ok: true };
    });
    const touchProjectRegistration = vi.fn(async () => {
      events.push('touch-registration');
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      system: { closeShowcaseSandbox },
      project: {
        watchProject: vi.fn(async () => {}),
        unwatchProject,
        touchProjectRegistration,
        loadProjectDocument: vi.fn(async () => null),
      },
      fs: {
        readDirectory: vi.fn(async () => []),
        readFile: vi.fn(async () => null),
        wordCount: vi.fn(async () => 0),
      },
      assets: { listTasks: vi.fn(async () => []) },
    };

    useAppStore.setState({ currentProject: SANDBOX_PROJECT } as never);
    retainScopeMount(useAppStore, SANDBOX_PROJECT.path);
    await associateWorkspaceProject(useAppStore, SANDBOX_PROJECT.path);

    const switchPromise = useAppStore.getState().openProject({
      projectId: '00101',
      name: '真实作品',
      path: 'C:/Books/RealNovel',
      type: 'novel',
    });

    await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().currentProject?.projectId).toBe('00000');
    expect(closeShowcaseSandbox).not.toHaveBeenCalled();
    expect(touchProjectRegistration).not.toHaveBeenCalled();

    unwatchGate.resolve();
    await waitFor(() => expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1));
    expect(touchProjectRegistration).not.toHaveBeenCalled();

    closeGate.resolve({ ok: true });
    const outcome = await switchPromise;
    expect(outcome.opened).toBe(true);

    // Late unmount microtask from old 00000 WorkspaceProjectScope must not re-unwatch
    releaseScopeMountDeferred(useAppStore, SANDBOX_PROJECT.path);
    await Promise.resolve();
    await Promise.resolve();

    expect(unwatchProject).toHaveBeenCalledTimes(1);
    expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      'unwatch:start',
      'unwatch:done',
      'closeSandbox:start',
      'closeSandbox:done',
      'touch-registration',
    ]);
    expect(useAppStore.getState().currentProject?.path).toBe('C:/Books/RealNovel');
  });

  it('tourStore.exitShowcaseAndCreateProject awaits both unwatchProject and closeShowcaseSandbox before opening NewProjectDialog', async () => {
    const events: string[] = [];
    const unwatchGate = deferred<void>();
    const closeGate = deferred<{ ok: boolean }>();

    const unwatchProject = vi.fn(async () => {
      events.push('unwatch:start');
      await unwatchGate.promise;
      events.push('unwatch:done');
    });
    const closeShowcaseSandbox = vi.fn(async () => {
      events.push('closeSandbox:start');
      await closeGate.promise;
      events.push('closeSandbox:done');
      return { ok: true };
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      system: { closeShowcaseSandbox },
      project: {
        watchProject: vi.fn(async () => {}),
        unwatchProject,
      },
      settings: { saveUserPreferences: vi.fn(async () => ({ ok: true })) },
    };

    useAppStore.setState({ currentProject: SANDBOX_PROJECT, newProjectDialogOpen: false } as never);
    retainScopeMount(useAppStore, SANDBOX_PROJECT.path);
    await associateWorkspaceProject(useAppStore, SANDBOX_PROJECT.path);

    const exitPromise = useTourStore.getState().exitShowcaseAndCreateProject();

    await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);
    expect(closeShowcaseSandbox).not.toHaveBeenCalled();

    releaseScopeMountDeferred(useAppStore, SANDBOX_PROJECT.path);

    unwatchGate.resolve();
    await waitFor(() => expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);

    closeGate.resolve({ ok: true });
    await exitPromise;

    expect(useAppStore.getState().newProjectDialogOpen).toBe(true);
    expect(unwatchProject).toHaveBeenCalledTimes(1);
    expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      'unwatch:start',
      'unwatch:done',
      'closeSandbox:start',
      'closeSandbox:done',
    ]);
  });
});
