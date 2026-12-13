import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitBranchListResult, GitCommitEntry } from '@closure/shared-contracts';
import { CodeEditor } from '../src/features/editor/file-editor/CodeEditor';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { TimelinePanel } from '../src/features/timeline/TimelinePanel';
import { NewProjectDialog } from '../src/shared/components/NewProjectDialog';
import { useOpenProject } from '../src/shared/hooks/useOpenProject';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { associateWorkspaceProject } from '../src/shared/store/projectSubscription';
import { useToastStore } from '../src/shared/store/toastStore';
import type { FileTab } from '../src/shared/store/fileTabsSlice';

function makeTab(id: string, path: string, content: string, extra?: Partial<FileTab>): FileTab {
  return {
    id,
    path,
    name: path.split('/').pop() ?? path,
    content,
    savedContent: content,
    kind: 'text',
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Round 17 (P1C13) — CodeEditor find focus protection, findRequest nonce/split isolation & TimelinePanel project reset', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    window.localStorage.clear();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(origAppState, true);

    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    if (typeof Range !== 'undefined') {
      Range.prototype.getClientRects = () =>
        [
          { top: 10, left: 10, right: 110, bottom: 28, width: 100, height: 18, x: 10, y: 10 },
        ] as unknown as DOMRectList;
      Range.prototype.getBoundingClientRect = () =>
        ({
          top: 10,
          left: 10,
          right: 110,
          bottom: 28,
          width: 100,
          height: 18,
          x: 10,
          y: 10,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => true),
      },
      agent: {
        onToolEvent: vi.fn(() => () => {}),
      },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'p-r17-a', name: 'Project A', path: '/proj-a', type: 'novel' },
      openFiles: [],
      activeFilePath: null,
      findRequest: null,
      spellCheck: false,
      agentRunStates: {},
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useAppStore.setState(origAppState, true);
  });

  // ── Micro P1 #1: CodeEditor find highlight must never steal focus from FindReplaceBar ──

  it('[Micro P1 #1] CodeEditor FindReplaceBar continuous typing "hero" keeps focus in search input with zero body corruption and restores focus on close', () => {
    const docText = 'line 1 intro\nalpha hero beta\nline 3 middle\nsecond hero tail\n';
    const filePath = '/proj-a/config.yaml';
    const file = makeTab('code-find-1', filePath, docText);
    useAppStore.setState({
      openFiles: [file],
      activeFilePath: filePath,
    } as never);

    const { container } = render(<CodeEditor file={file} />);
    const ta = container.querySelector('textarea.code-editor-textarea') as HTMLTextAreaElement;
    expect(ta).toBeTruthy();

    // Open FindReplaceBar via Ctrl+F
    fireEvent.keyDown(ta, { key: 'f', ctrlKey: true });
    const findInput = screen.getByPlaceholderText('查找…') as HTMLInputElement;
    expect(document.activeElement).toBe(findInput);

    const focusSpy = vi.spyOn(ta, 'focus');

    // Simulate continuous typing "h" -> "he" -> "her" -> "hero"
    const typedSteps = ['h', 'he', 'her', 'hero'];
    for (const step of typedSteps) {
      fireEvent.change(findInput, { target: { value: step } });
      expect(document.activeElement).toBe(findInput);
      expect(focusSpy).not.toHaveBeenCalled();
      expect(ta.value).toBe(docText);
      expect(useAppStore.getState().openFiles[0]?.content).toBe(docText);
    }

    // First match "hero" highlighted via selectionRange without stealing focus
    const firstHeroStart = docText.indexOf('hero');
    const secondHeroStart = docText.indexOf('hero', firstHeroStart + 1);
    expect(screen.getByText('1/2')).toBeInTheDocument();
    expect(ta.selectionStart).toBe(firstHeroStart);
    expect(ta.selectionEnd).toBe(firstHeroStart + 4);
    expect(document.activeElement).toBe(findInput);

    // Navigate next / prev matches via Enter / Shift+Enter — focus still stays in findInput
    fireEvent.keyDown(findInput, { key: 'Enter' });
    expect(screen.getByText('2/2')).toBeInTheDocument();
    expect(ta.selectionStart).toBe(secondHeroStart);
    expect(ta.selectionEnd).toBe(secondHeroStart + 4);
    expect(document.activeElement).toBe(findInput);
    expect(focusSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(findInput, { key: 'Enter', shiftKey: true });
    expect(screen.getByText('1/2')).toBeInTheDocument();
    expect(ta.selectionStart).toBe(firstHeroStart);
    expect(ta.selectionEnd).toBe(firstHeroStart + 4);
    expect(document.activeElement).toBe(findInput);
    expect(focusSpy).not.toHaveBeenCalled();
    expect(ta.value).toBe(docText);

    // Closing via Escape returns focus to the editor textarea
    fireEvent.keyDown(findInput, { key: 'Escape' });
    expect(screen.queryByRole('search')).toBeNull();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(ta);

    // Re-open via Ctrl+F and close via close button -> focus also returns to textarea
    fireEvent.keyDown(ta, { key: 'f', ctrlKey: true });
    const reopenedInput = screen.getByPlaceholderText('查找…');
    expect(document.activeElement).toBe(reopenedInput);
    focusSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '关闭查找栏 (Esc)' }));
    expect(screen.queryByRole('search')).toBeNull();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(ta);
  });

  // ── Micro P1 #2: findRequest nonce isolation, project reset & split-pane active-only routing ──

  it('[Micro P1 #2] stale findRequest never auto-opens FindReplaceBar on remounted CodeEditor or TiptapEditor, while a new requestFind opens normally', async () => {
    const file1 = makeTab('f1', '/proj-a/a.yaml', 'name: alpha\n');
    const file2 = makeTab('f2', '/proj-a/b.yaml', 'name: beta\n');

    // 1. Mount CodeEditor #1, trigger requestFind('find'), verify it opens, then close it
    const view1 = render(<CodeEditor file={file1} />);
    act(() => {
      useAppStore.getState().requestFind('find');
    });
    expect(screen.getByRole('search')).toBeInTheDocument();
    const staleNonce = useAppStore.getState().findRequest?.nonce ?? 0;
    expect(staleNonce).toBeGreaterThan(0);

    fireEvent.keyDown(screen.getByPlaceholderText('查找…'), { key: 'Escape' });
    expect(screen.queryByRole('search')).toBeNull();
    view1.unmount();

    // 2. Mount fresh CodeEditor #2 while stale findRequest still lives in store -> must NOT auto-open
    const view2 = render(<CodeEditor file={file2} />);
    expect(screen.queryByRole('search')).toBeNull();
    expect(useAppStore.getState().findRequest?.nonce).toBe(staleNonce);

    // Triggering a NEW requestFind DOES open CodeEditor #2's FindReplaceBar
    act(() => {
      useAppStore.getState().requestFind('replace');
    });
    expect(screen.getByRole('search')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('替换为…')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByPlaceholderText('查找…'), { key: 'Escape' });
    expect(screen.queryByRole('search')).toBeNull();
    view2.unmount();

    // 3. Mount fresh TiptapEditor while stale findRequest still lives in store -> must NOT auto-open
    const view3 = render(<TiptapEditor content="第一章正文内容" format="markdown" editable />);
    await waitFor(() => {
      expect(view3.container.querySelector('.tiptap')?.textContent).toContain('第一章正文内容');
    });
    expect(screen.queryByRole('search')).toBeNull();

    // Triggering a NEW requestFind DOES open TiptapEditor's FindReplaceBar
    act(() => {
      useAppStore.getState().requestFind('find');
    });
    expect(screen.getByRole('search')).toBeInTheDocument();
    view3.unmount();
  });

  it('[Micro P1 #2] switching project clears findRequest via registerProjectReset and subsequent requestFind still triggers cleanly', async () => {
    act(() => {
      useAppStore.getState().requestFind('find');
    });
    const firstNonce = useAppStore.getState().findRequest?.nonce ?? 0;
    expect(firstNonce).toBeGreaterThan(0);

    // Switch project A -> B triggers projectSubscription -> runProjectResets()
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p-r17-b', name: 'Project B', path: '/proj-b', type: 'novel' },
      } as never);
    });
    expect(useAppStore.getState().findRequest).toBeNull();

    // Mount TiptapEditor in Project B -> no auto-open; new requestFind uses monotonic nonce & opens bar
    const view = render(<TiptapEditor content="项目 B 正文" format="markdown" editable />);
    await waitFor(() => {
      expect(view.container.querySelector('.tiptap')?.textContent).toContain('项目 B 正文');
    });
    expect(screen.queryByRole('search')).toBeNull();

    act(() => {
      useAppStore.getState().requestFind('find');
    });
    expect(useAppStore.getState().findRequest?.nonce).toBeGreaterThan(firstNonce);
    expect(screen.getByRole('search')).toBeInTheDocument();
    view.unmount();
  });

  it('[Micro P1 #2] split-pane active routing: requestFind opens ONLY the focused/last-focused editor (or primary pane if none focused) and keeps Ctrl+F pane-scoped', async () => {
    const fileRight = makeTab('split-right', '/proj-a/split.yaml', 'key: split-value\n');
    const { container } = render(
      <div>
        <button type="button" data-testid="fake-topbar-find">
          TopBar Find
        </button>
        <div data-testid="pane-main">
          <TiptapEditor content="主编辑区正文" format="markdown" editable />
        </div>
        <div data-testid="pane-split">
          <CodeEditor file={fileRight} />
        </div>
      </div>,
    );

    const mainPane = screen.getByTestId('pane-main');
    const splitPane = screen.getByTestId('pane-split');
    const topBarBtn = screen.getByTestId('fake-topbar-find');

    await waitFor(() => {
      expect(mainPane.querySelector('.tiptap')?.textContent).toContain('主编辑区正文');
    });

    // 1. Neither pane focused yet -> requestFind targets primary (first-mounted) pane only
    act(() => {
      useAppStore.getState().requestFind('find');
    });
    expect(within(mainPane).getByRole('search')).toBeInTheDocument();
    expect(within(splitPane).queryByRole('search')).toBeNull();

    // Close main pane find bar
    fireEvent.keyDown(within(mainPane).getByPlaceholderText('查找…'), { key: 'Escape' });
    expect(container.querySelectorAll('[role="search"]')).toHaveLength(0);

    // 2. Focus the split CodeEditor, then move focus to TopBar button (simulating menu click)
    const splitTextarea = splitPane.querySelector(
      'textarea.code-editor-textarea',
    ) as HTMLTextAreaElement;
    fireEvent.focus(splitTextarea);
    topBarBtn.focus();
    expect(document.activeElement).toBe(topBarBtn);

    act(() => {
      useAppStore.getState().requestFind('find');
    });
    expect(within(splitPane).getByRole('search')).toBeInTheDocument();
    expect(within(mainPane).queryByRole('search')).toBeNull();

    // Close split pane find bar
    fireEvent.keyDown(within(splitPane).getByPlaceholderText('查找…'), { key: 'Escape' });
    expect(container.querySelectorAll('[role="search"]')).toHaveLength(0);

    // 3. Local Ctrl+F inside main TiptapEditor still opens ONLY main pane
    const tiptapEl = mainPane.querySelector('.tiptap') as HTMLElement;
    fireEvent.keyDown(tiptapEl, { key: 'f', ctrlKey: true });
    expect(within(mainPane).getByRole('search')).toBeInTheDocument();
    expect(within(splitPane).queryByRole('search')).toBeNull();
  });

  // ── Micro P2 #4: TimelinePanel clears stale commits, branches, diff & drafts on project switch ──

  it('[Micro P2 #4] TimelinePanel switching from Git Project A to non-Git Project B clears commits, branches, IF banner, and node/branch drafts', async () => {
    const now = Math.floor(Date.now() / 1000);
    const projectACommits: GitCommitEntry[] = [
      {
        oid: 'aaaaaaa111111111',
        parents: [],
        message: '项目A独有提交记录',
        author: 'AuthorA',
        timestamp: now - 120,
      },
    ];
    const projectABranches: GitBranchListResult = {
      currentBranch: 'if/proj-a-route',
      branches: [
        {
          name: 'main',
          headOid: 'aaaaaaa111111111',
          isCurrent: false,
          isIfBranch: false,
          displayLabel: 'main',
        },
        {
          name: 'if/proj-a-route',
          headOid: 'aaaaaaa111111111',
          isCurrent: true,
          isIfBranch: true,
          displayLabel: 'if/proj-a-route',
        },
      ],
    };

    const repoStateByPath: Record<string, boolean> = {
      '/proj-a': true,
      '/proj-b': false,
    };
    const commitsByPath: Record<string, GitCommitEntry[]> = {
      '/proj-a': projectACommits,
      '/proj-b': [],
    };
    const branchesByPath: Record<string, GitBranchListResult> = {
      '/proj-a': projectABranches,
      '/proj-b': {
        currentBranch: 'main',
        branches: [
          { name: 'main', headOid: '', isCurrent: true, isIfBranch: false, displayLabel: 'main' },
        ],
      },
    };

    let toolEventCb: ((data: { type: string }) => void) | null = null;
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      git: {
        gitIsRepo: vi.fn(async (dir: string) => Boolean(repoStateByPath[dir])),
        gitLog: vi.fn(async (dir: string) => commitsByPath[dir] ?? []),
        gitListBranches: vi.fn(async (dir: string, opts?: { detailed?: boolean }) =>
          opts?.detailed
            ? branchesByPath[dir]
            : (branchesByPath[dir]?.branches ?? []).map((b) => b.name),
        ),
        gitCurrentBranch: vi.fn(async (dir: string) => branchesByPath[dir]?.currentBranch ?? ''),
        gitCommitDiff: vi.fn(async () => [
          { filepath: 'chapters/proj-a-ch1.md', status: 'modified' },
        ]),
        gitInit: vi.fn(async (dir: string) => {
          repoStateByPath[dir] = true;
          return { initialized: true };
        }),
      },
      agent: {
        onToolEvent: vi.fn((cb: (data: { type: string }) => void) => {
          toolEventCb = cb;
          return () => {
            toolEventCb = null;
          };
        }),
      },
    };

    render(<TimelinePanel />);

    // Wait for Project A timeline to load with its commit & IF branch banner
    await screen.findByText('项目A独有提交记录');
    expect(screen.getByTestId('timeline-if-active-banner')).toBeInTheDocument();
    expect((screen.getByTestId('timeline-branch-select') as HTMLSelectElement).value).toBe(
      'if/proj-a-route',
    );

    // Open create-node form and type drafts for nodeMessage & nodeTag
    fireEvent.click(screen.getByRole('button', { name: '保存进度' }));
    const msgInput = screen.getByPlaceholderText('版本说明（必填）') as HTMLInputElement;
    const tagInput = screen.getByPlaceholderText('标记（可选）') as HTMLInputElement;
    fireEvent.change(msgInput, { target: { value: '项目A未提交草稿说明' } });
    fireEvent.change(tagInput, { target: { value: 'v-a-draft' } });
    expect(msgInput.value).toBe('项目A未提交草稿说明');
    expect(tagInput.value).toBe('v-a-draft');

    // Also type a create-branch draft
    fireEvent.click(screen.getByTestId('timeline-header-create-if-btn'));
    const branchInput = screen.getByTestId('timeline-if-branch-input') as HTMLInputElement;
    fireEvent.change(branchInput, { target: { value: 'stale-branch-a' } });
    expect(branchInput.value).toBe('stale-branch-a');

    // Re-open create-node form so showCreateNode is true at the moment of project switch
    fireEvent.click(screen.getByRole('button', { name: '保存进度' }));
    expect((screen.getByPlaceholderText('版本说明（必填）') as HTMLInputElement).value).toBe(
      '项目A未提交草稿说明',
    );

    // Switch to non-Git Project B
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p-r17-b', name: 'Project B', path: '/proj-b', type: 'novel' },
      } as never);
    });

    // Non-Git onboarding renders immediately with ZERO Project A commits/branches/drafts
    await screen.findByRole('button', { name: '开启版本管理' });
    expect(screen.queryByText('项目A独有提交记录')).toBeNull();
    expect(screen.queryByTestId('timeline-if-active-banner')).toBeNull();
    expect(screen.queryByPlaceholderText('版本说明（必填）')).toBeNull();

    // Initialize Project B as an empty Git repo and verify every draft & state field is clean
    fireEvent.click(screen.getByRole('button', { name: '开启版本管理' }));
    await screen.findByTestId('timeline-branch-select');
    expect((screen.getByTestId('timeline-branch-select') as HTMLSelectElement).value).toBe('main');
    expect(screen.queryByText('项目A独有提交记录')).toBeNull();
    expect(screen.queryByTestId('timeline-if-active-banner')).toBeNull();
    expect(screen.queryByPlaceholderText('版本说明（必填）')).toBeNull();

    // Opening create-node & create-branch forms in Project B shows completely empty inputs
    fireEvent.click(screen.getByRole('button', { name: '保存进度' }));
    expect((screen.getByPlaceholderText('版本说明（必填）') as HTMLInputElement).value).toBe('');
    expect((screen.getByPlaceholderText('标记（可选）') as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getByTestId('timeline-header-create-if-btn'));
    expect((screen.getByTestId('timeline-if-branch-input') as HTMLInputElement).value).toBe('');

    // Same-project refresh returning isRepo=false (e.g. .git removed externally) also clears state cleanly
    fireEvent.change(screen.getByTestId('timeline-if-branch-input'), {
      target: { value: 'temp-b-draft' },
    });
    repoStateByPath['/proj-b'] = false;
    await act(async () => {
      toolEventCb?.({ type: 'git:changed' });
    });
    await screen.findByRole('button', { name: '开启版本管理' });
    expect(screen.queryByTestId('timeline-if-branch-input')).toBeNull();
  });

  it('[Micro P2 #4] TimelinePanel clears stale Project A timeline immediately while slow Project C is still checking gitIsRepo', async () => {
    const now = Math.floor(Date.now() / 1000);
    const projectCGate = deferred<boolean>();

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      git: {
        gitIsRepo: vi.fn((dir: string) => {
          if (dir === '/proj-c') return projectCGate.promise;
          return Promise.resolve(true);
        }),
        gitLog: vi.fn(
          async (dir: string): Promise<GitCommitEntry[]> =>
            dir === '/proj-c'
              ? [
                  {
                    oid: 'ccccccc111111111',
                    parents: [],
                    message: '项目C新提交',
                    author: 'AuthorC',
                    timestamp: now,
                  },
                ]
              : [
                  {
                    oid: 'aaaaaaa222222222',
                    parents: [],
                    message: '项目A旧提交',
                    author: 'AuthorA',
                    timestamp: now,
                  },
                ],
        ),
        gitListBranches: vi.fn(
          async (dir: string): Promise<GitBranchListResult> => ({
            currentBranch: dir === '/proj-c' ? 'main' : 'if/old-a',
            branches: [
              {
                name: dir === '/proj-c' ? 'main' : 'if/old-a',
                headOid: '111',
                isCurrent: true,
                isIfBranch: dir !== '/proj-c',
                displayLabel: 'branch',
              },
            ],
          }),
        ),
        gitCurrentBranch: vi.fn(async (dir: string) => (dir === '/proj-c' ? 'main' : 'if/old-a')),
        gitCommitDiff: vi.fn(async () => []),
      },
      agent: {
        onToolEvent: vi.fn(() => () => {}),
      },
    };

    render(<TimelinePanel />);
    await screen.findByText('项目A旧提交');
    expect(screen.getByTestId('timeline-if-active-banner')).toBeInTheDocument();

    // Switch to slow Project C: BEFORE gitIsRepo(C) resolves, Project A's commits/banner are already cleared
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p-r17-c', name: 'Project C', path: '/proj-c', type: 'novel' },
      } as never);
    });
    expect(screen.queryByText('项目A旧提交')).toBeNull();
    expect(screen.queryByTestId('timeline-if-active-banner')).toBeNull();

    // Resolve Project C -> Project C's commit renders cleanly
    await act(async () => {
      projectCGate.resolve(true);
    });
    await screen.findByText('项目C新提交');
    expect(screen.queryByText('项目A旧提交')).toBeNull();
  });

  // ── Round 17 R1 Review Fixes: P1-1 watch-release ordering, BLOCKER-1/2 UI close-before-create/open, NIT-2 handleInit guard ──

  it('[R1 P1-1] ordinary project closeProject and A->B openProject await releaseWorkspaceProjectWatch (unwatchProject) before switching store state or firing fallback loadProjectDocument(B)', async () => {
    const events: string[] = [];
    let activeWatchedPath: string | null = null;
    const unwatchGateClose = deferred<void>();
    const unwatchGateSwitch = deferred<void>();
    let unwatchPhase: 'close' | 'switch' | 'free' = 'close';

    const watchProject = vi.fn(async (dir: string) => {
      activeWatchedPath = dir;
      events.push(`watch:${dir}`);
    });
    const unwatchProject = vi.fn(async () => {
      events.push(`unwatch:start:${activeWatchedPath ?? 'none'}`);
      if (unwatchPhase === 'close') await unwatchGateClose.promise;
      else if (unwatchPhase === 'switch') await unwatchGateSwitch.promise;
      activeWatchedPath = null;
      events.push('unwatch:done');
    });
    const loadProjectDocument = vi.fn(async (dir: string) => {
      if (activeWatchedPath && activeWatchedPath !== dir) {
        throw new Error(`cross-project access denied: bound=${activeWatchedPath} target=${dir}`);
      }
      events.push(`loadDoc:${dir}`);
      return null;
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      project: {
        watchProject,
        unwatchProject,
        loadProjectDocument,
        touchProjectRegistration: vi.fn(async () => {}),
      },
      fs: {
        readDirectory: vi.fn(async () => []),
        readFile: vi.fn(async () => null),
        wordCount: vi.fn(async () => 0),
      },
      assets: { listTasks: vi.fn(async () => []) },
      agent: { onToolEvent: vi.fn(() => () => {}) },
    };

    try {
      // 1. Ordinary project A -> closeProject() must await unwatchProject BEFORE currentProject becomes null
      const projA = { projectId: 'p-ord-a', name: 'Ord A', path: '/ord-a', type: 'novel' as const };
      useAppStore.setState({ currentProject: projA } as never);
      await associateWorkspaceProject(useAppStore, projA.path);
      expect(activeWatchedPath).toBe('/ord-a');

      events.length = 0;
      const closePromise = useAppStore.getState().closeProject();
      await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));
      // Still blocked on unwatchGateClose -> store MUST NOT have flipped to bookshelf (null) yet!
      expect(useAppStore.getState().currentProject?.path).toBe('/ord-a');

      unwatchGateClose.resolve();
      const closeOutcome = await closePromise;
      expect(closeOutcome.closed).toBe(true);
      expect(useAppStore.getState().currentProject).toBeNull();
      expect(activeWatchedPath).toBeNull();
      expect(events).toEqual(['unwatch:start:/ord-a', 'unwatch:done']);

      // 2. Ordinary project A -> B direct openProject(B) awaits unwatchProject BEFORE currentProject=B & loadProjectDocument(B)
      unwatchPhase = 'switch';
      unwatchProject.mockClear();
      loadProjectDocument.mockClear();
      events.length = 0;

      useAppStore.setState({ currentProject: projA } as never);
      await associateWorkspaceProject(useAppStore, projA.path);
      events.length = 0;
      loadProjectDocument.mockClear();

      const projB = { projectId: 'p-ord-b', name: 'Ord B', path: '/ord-b', type: 'novel' as const };
      const switchPromise = useAppStore.getState().openProject(projB);
      await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));
      // While unwatch(A) is in flight, currentProject stays A and loadProjectDocument(B) has NOT fired!
      expect(useAppStore.getState().currentProject?.path).toBe('/ord-a');
      expect(loadProjectDocument).not.toHaveBeenCalled();

      unwatchGateSwitch.resolve();
      const openOutcome = await switchPromise;
      expect(openOutcome.opened).toBe(true);
      expect(useAppStore.getState().currentProject?.path).toBe('/ord-b');
      await waitFor(() => expect(loadProjectDocument).toHaveBeenCalledWith('/ord-b'));
      expect(events).toEqual(['unwatch:start:/ord-a', 'unwatch:done', 'loadDoc:/ord-b']);
    } finally {
      unwatchPhase = 'free';
      unwatchGateClose.resolve();
      unwatchGateSwitch.resolve();
    }
  });

  it('[R1 BLOCKER-1/2 UI] NewProjectDialog & useOpenProject safely close and await unwatchProject for ordinary open project A before write IPCs, while preserving Cancel', async () => {
    document.documentElement.dataset.motion = 'reduced';
    const events: string[] = [];
    let boundDir: string | null = null;
    const assertUnbound = (channel: string) => {
      if (boundDir !== null)
        throw new Error(`${channel}: cross-project access denied (bound=${boundDir})`);
    };

    const unwatchProject = vi.fn(async () => {
      events.push(`unwatch:${boundDir ?? 'none'}`);
      boundDir = null;
    });
    const watchProject = vi.fn(async (dir: string) => {
      boundDir = dir;
    });
    const createProjectDirectory = vi.fn(async (_parent: string, title: string) => {
      assertUnbound('project:create-directory');
      events.push('create-directory');
      return `/books/${title}`;
    });
    const copyCoverImage = vi.fn(async () => {
      assertUnbound('project:copy-cover-image');
      events.push('copy-cover-image');
      return 'cover.png';
    });
    const ensureProjectRegistration = vi.fn(async () => {
      assertUnbound('project:ensure-registration');
      events.push('ensure-registration');
      return { projectId: '00222' };
    });
    const saveProjectMeta = vi.fn(async () => {
      assertUnbound('project:save-meta');
      events.push('save-meta');
      return { ok: true };
    });
    const pickProjectDirectory = vi.fn<() => Promise<string | null>>();
    const loadProjectMeta = vi.fn();

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      project: {
        watchProject,
        unwatchProject,
        createProjectDirectory,
        copyCoverImage,
        pickCoverImage: vi.fn(async () => '/img/cover.png'),
        pickProjectDirectory,
        loadProjectMeta,
        ensureProjectRegistration,
        saveProjectMeta,
        ensureProjectDocument: vi.fn(async () => {
          assertUnbound('project:ensure-document');
          events.push('ensure-document');
        }),
        touchProjectRegistration: vi.fn(async () => {}),
        loadProjectDocument: vi.fn(async () => null),
      },
      fs: {
        readDirectory: vi.fn(async () => []),
        readFile: vi.fn(async () => null),
        wordCount: vi.fn(async () => 0),
      },
      assets: { listTasks: vi.fn(async () => []) },
      agent: { onToolEvent: vi.fn(() => () => {}) },
    };

    try {
      const projA = {
        projectId: '00111',
        name: 'Ordinary A',
        path: '/books/ord-a',
        type: 'novel' as const,
      };
      useAppStore.setState({
        currentProject: projA,
        initProjectContentModeConfig: vi.fn(async () => {
          events.push('init-content-mode');
        }),
      } as never);
      await associateWorkspaceProject(useAppStore, projA.path);
      expect(boundDir).toBe('/books/ord-a');

      // 1. NewProjectDialog while ordinary project A is open -> awaits closeProject+unwatch BEFORE create/copy/save
      const onClose = vi.fn();
      const view = render(<NewProjectDialog onClose={onClose} />);
      await userEvent.type(screen.getByPlaceholderText('项目名称'), '新建小说B');
      await userEvent.click(screen.getByRole('button', { name: '选择封面图片' }));
      await userEvent.click(screen.getByRole('button', { name: '创建' }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

      expect(events).toEqual([
        'unwatch:/books/ord-a',
        'create-directory',
        'copy-cover-image',
        'ensure-registration',
        'save-meta',
        'init-content-mode',
      ]);
      expect(useAppStore.getState().currentProject?.path).toBe('/books/新建小说B');
      view.unmount();

      // 2. useOpenProject while ordinary project is open: Cancel keeps active project; Confirm closes & unwatches first
      events.length = 0;
      unwatchProject.mockClear();
      ensureProjectRegistration.mockClear();
      saveProjectMeta.mockClear();
      useAppStore.setState({ currentProject: projA } as never);
      await associateWorkspaceProject(useAppStore, projA.path);
      expect(boundDir).toBe('/books/ord-a');

      const { result } = renderHook(() => useOpenProject());

      // Cancel on external dir confirmation -> ordinary project A remains open & bound
      pickProjectDirectory.mockResolvedValueOnce('/external/uninit-cancel');
      loadProjectMeta.mockResolvedValueOnce(null);
      let openPromise!: Promise<void>;
      act(() => {
        openPromise = result.current();
      });
      await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
      act(() => {
        useConfirmStore.getState().resolveConfirm(false);
      });
      await act(async () => {
        await openPromise;
      });
      expect(useAppStore.getState().currentProject?.path).toBe('/books/ord-a');
      expect(unwatchProject).not.toHaveBeenCalled();

      // Confirm -> closes & unwatches ordinary project A before ensure-registration / save-meta
      pickProjectDirectory.mockResolvedValueOnce('/external/confirmed-b');
      loadProjectMeta.mockResolvedValueOnce(null);
      act(() => {
        openPromise = result.current();
      });
      await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
      act(() => {
        useConfirmStore.getState().resolveConfirm(true, 'novel');
      });
      await act(async () => {
        await openPromise;
      });

      expect(events).toEqual(['unwatch:/books/ord-a', 'ensure-registration', 'save-meta']);
      expect(useAppStore.getState().currentProject?.path).toBe('/external/confirmed-b');
    } finally {
      delete document.documentElement.dataset.motion;
      useConfirmStore.setState({
        confirmOpen: false,
        confirmOptions: null,
        confirmResolve: null,
        confirmChoiceResolve: null,
      });
    }
  });

  it('[R1 NIT-2] TimelinePanel handleInit resets initializing on project switch and drops stale gitInit rejection without showing initError on Project B', async () => {
    const initGateA = deferred<{ initialized: boolean }>();

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      git: {
        gitIsRepo: vi.fn(async () => false),
        gitInit: vi.fn((dir: string) => {
          if (dir === '/proj-a') return initGateA.promise;
          return Promise.resolve({ initialized: true });
        }),
        gitLog: vi.fn(async () => []),
        gitListBranches: vi.fn(async () => ({ currentBranch: 'main', branches: [] })),
        gitCurrentBranch: vi.fn(async () => 'main'),
        gitCommitDiff: vi.fn(async () => []),
      },
      agent: { onToolEvent: vi.fn(() => () => {}) },
    };

    render(<TimelinePanel />);
    const initBtnA = await screen.findByRole('button', { name: '开启版本管理' });
    expect(initBtnA).not.toBeDisabled();

    // Start gitInit(A) -> button enters initializing state
    fireEvent.click(initBtnA);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '正在开启...' })).toBeDisabled();
    });

    // Switch to non-Git Project B while gitInit(A) is still pending -> initializing MUST reset immediately
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p-r17-b', name: 'Project B', path: '/proj-b', type: 'novel' },
      } as never);
    });
    const initBtnB = await screen.findByRole('button', { name: '开启版本管理' });
    expect(initBtnB).not.toBeDisabled();

    // Stale gitInit(A) rejects -> MUST NOT leak initError alert onto Project B!
    await act(async () => {
      initGateA.reject(new Error('git init failed on A'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: '开启版本管理' })).not.toBeDisabled();
  });
});
