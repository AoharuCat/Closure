/**
 * C4.2 W2（design §2.2 / D5）：Timeline restore 的在途 run 预检（体验面——shell
 * git:restore-version handler 的同位权威拦截兜底）。
 *
 * 两态：leader run 在途 → 预检先拦（warning toast + 不触 dirty 检查与恢复调用）；
 * 无 run → 照常走恢复链（gitRestoreVersion 被调）。镜像 rippleImpactTrigger.test.tsx
 * 的 store 直 set + api mock 形态。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitRestoreInput, GitRestoreResult } from '@closure/shared-contracts';

const apiMocks = vi.hoisted(() => ({
  gitIsRepo: vi.fn(async () => true),
  gitLog: vi.fn(async () => [
    {
      oid: 'abcdef1234567890abcdef1234567890abcdef1234',
      parents: [] as string[],
      message: '项目创建',
      author: 'Closure',
      timestamp: Math.floor(Date.now() / 1000),
      tag: undefined,
    },
  ]),
  gitListBranches: vi.fn(async () => ['main']),
  gitCurrentBranch: vi.fn(async () => 'main'),
  gitCommitDiff: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => ({ oid: 'x' })),
  gitCheckoutBranch: vi.fn(async () => {}),
  gitCreateBranch: vi.fn(async () => {}),
  gitInit: vi.fn(async () => ({ initialized: true })),
  gitStatusCount: vi.fn(async () => 0),
  gitRestoreVersion: vi.fn<(input: GitRestoreInput) => Promise<GitRestoreResult>>(),
  gitFileAtCommit: vi.fn(async () => null),
}));
vi.mock('../src/shared/api/git', () => apiMocks);

const toastMocks = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../src/shared/store/toastStore', () => ({
  // TimelinePanel hook 形态消费 + projectRunBusy getState 形态消费——两形态同供。
  useToastStore: Object.assign(
    vi.fn((sel: (s: { showToast: typeof toastMocks.showToast }) => unknown) =>
      sel({ showToast: toastMocks.showToast }),
    ),
    { getState: () => ({ showToast: toastMocks.showToast }) },
  ),
}));

import { TimelinePanel } from '../src/features/timeline/TimelinePanel';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { registerEditorContentFlush } from '../src/shared/store/editorContentFlush';
import { registerCloseSaveParticipant } from '../src/shared/hooks/closeSaveParticipants';
import { registerPendingEdit } from '../src/shared/store/pendingEditCoordinator';
import { useRestoreRequestStore } from '../src/shared/store/restoreRequestStore';

const PROJ = '/proj';
const requestConfirm = vi.fn(async (_options: { message: string }) => true);
const readRecovery = vi.fn();
const recoveryInventory = () => ({
  projectPath: PROJ,
  work: { namespace: 'project', workId: 'work-p1', registryId: '00001' },
  inspectedAtMs: 1,
  assets: [
    {
      assetClass: 'project-files-git',
      present: true,
      counts: { chapters: 1 },
      rebuildPathway: 'not-rebuildable',
      note: 'Presence only.',
    },
    {
      assetClass: 'manual-curation',
      present: false,
      counts: {},
      rebuildPathway: 'not-rebuildable',
      note: 'Limited probe.',
    },
  ],
  scenarioNotes: [],
});
function restored(input: GitRestoreInput): GitRestoreResult {
  return {
    version: 1,
    state: 'restored',
    phase: 'complete',
    effect: 'confirmed',
    projectPath: input.projectPath,
    actionId: input.actionId,
    selectedOid: input.targetOid,
    work: { namespace: 'project', workId: 'work-p1', registryId: '00001' },
    preOid: 'a'.repeat(40),
    resultOid: 'b'.repeat(40),
    native: {
      projectPath: input.projectPath,
      conversationId: '1',
      requestId: '1',
      entryId: '1',
      bindingSha256: 'c'.repeat(64),
    },
    protection: {
      manifestPath: '/protected/manifest.json',
      manifestSha256: 'd'.repeat(64),
      preOid: 'a'.repeat(40),
    },
    invalidation: { state: 'completed' },
    reconcile: { state: 'completed', totalFailures: 0, failures: [] },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function setStoreState(runStates: Record<string, unknown>): void {
  useAppStore.setState({
    currentProject: { projectId: '00001', name: 'P', path: PROJ, type: 'novel' },
    agentRunStates: runStates,
    resolvedLocale: 'zh-CN',
    openFiles: [],
    chaptersMetaPending: false,
  } as never);
}

describe('Timeline restore 在途 run 预检（C4.2 W2 D5）', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    apiMocks.gitStatusCount.mockClear();
    apiMocks.gitRestoreVersion.mockReset().mockImplementation(async (input) => restored(input));
    useRestoreRequestStore.setState({ entries: [] });
    toastMocks.showToast.mockClear();
    requestConfirm.mockClear().mockResolvedValue(true);
    readRecovery.mockReset().mockResolvedValue(recoveryInventory());
    useConfirmStore.setState({ requestConfirm } as never);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { onToolEvent: () => () => {} },
      system: { readSourceLifecycleDetails: vi.fn(), readSourceLifecycleRecovery: readRecovery },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderAndFindRestoreButton(): Promise<HTMLButtonElement> {
    render(<TimelinePanel />);
    fireEvent.click(await screen.findByRole('button', { name: '查看这个版本的改动' }));
    return screen.findByRole('button', { name: '恢复到此版本' }) as Promise<HTMLButtonElement>;
  }

  it('leader run 在途 → 恢复控件禁用，不触 dirty 检查与恢复调用', async () => {
    setStoreState({
      s1: { sessionId: 's1', phase: 'running', projectPath: PROJ, updatedAt: 1 },
    });
    const btn = await renderAndFindRestoreButton();

    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(apiMocks.gitStatusCount).not.toHaveBeenCalled();
    expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
    expect(readRecovery).not.toHaveBeenCalled();
  });

  it('无 run → 先确认恢复范围，再调用 gitRestoreVersion', async () => {
    setStoreState({});
    const btn = await renderAndFindRestoreButton();

    await act(async () => {
      fireEvent.click(btn);
    });
    await waitFor(() => expect(apiMocks.gitRestoreVersion).toHaveBeenCalledTimes(1));

    expect(requestConfirm).toHaveBeenCalledTimes(1);
    expect(requestConfirm.mock.calls[0][0].message).toContain('main');
    expect(requestConfirm.mock.calls[0][0].message).toContain('不代表已经备份');
    expect(requestConfirm.mock.calls[0][0].message).toContain(
      '人工校对、运行记录、会话与草稿不会随文件一起回退',
    );
    expect(readRecovery).toHaveBeenCalledExactlyOnceWith({ projectPath: PROJ });
    expect(apiMocks.gitRestoreVersion.mock.calls[0][0]).toEqual({
      projectPath: PROJ,
      targetOid: 'abcdef1234567890abcdef1234567890abcdef1234',
      actionId: expect.any(String),
      message: expect.stringContaining('abcdef1'),
    });
  });

  it('bg 子会话 run 态（sessionRole=child）不拦——口径绑 leader', async () => {
    setStoreState({
      bg: {
        sessionId: 'bg',
        phase: 'running',
        projectPath: PROJ,
        sessionRole: 'child',
        updatedAt: 1,
      },
    });
    const btn = await renderAndFindRestoreButton();

    await act(async () => {
      fireEvent.click(btn);
    });
    await waitFor(() => expect(apiMocks.gitRestoreVersion).toHaveBeenCalledTimes(1));
    // 不出现「run 在途」拦截 toast（恢复成功的 success toast 是正常路径，不算）。
    const blockedToast = toastMocks.showToast.mock.calls.find((call) =>
      String(call[0]).includes('有正在进行的任务'),
    );
    expect(blockedToast).toBeUndefined();
  });

  it('an unreadable inventory stops before confirmation and restore, retaining the selected version', async () => {
    setStoreState({});
    readRecovery.mockRejectedValueOnce(new Error('disk unavailable'));
    fireEvent.click(await renderAndFindRestoreButton());
    await waitFor(() =>
      expect(toastMocks.showToast).toHaveBeenCalledWith(
        expect.stringContaining('恢复未开始'),
        'error',
      ),
    );
    expect(requestConfirm).not.toHaveBeenCalled();
    expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
    expect((await screen.findByRole('button', { name: '恢复到此版本' })).disabled).toBe(false);
  });

  it('an inventory from another work registry never reaches a destructive confirmation', async () => {
    setStoreState({});
    readRecovery.mockResolvedValueOnce({
      ...recoveryInventory(),
      work: { namespace: 'project', workId: 'other', registryId: '00002' },
    });
    fireEvent.click(await renderAndFindRestoreButton());
    await waitFor(() => expect(toastMocks.showToast).toHaveBeenCalled());
    expect(requestConfirm).not.toHaveBeenCalled();
    expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
  });

  it('double clicks share one preflight and one genuine confirmation', async () => {
    setStoreState({});
    const pending = deferred<ReturnType<typeof recoveryInventory>>();
    readRecovery.mockReturnValueOnce(pending.promise);
    const button = await renderAndFindRestoreButton();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(readRecovery).toHaveBeenCalledTimes(1);
    expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
    await act(async () => {
      pending.resolve(recoveryInventory());
    });
    await waitFor(() => expect(apiMocks.gitRestoreVersion).toHaveBeenCalledTimes(1));
    expect(requestConfirm).toHaveBeenCalledTimes(1);
  });

  it.each(['inventory', 'confirmation'] as const)(
    'project A→B→A during %s invalidates the original action',
    async (phase) => {
      setStoreState({});
      const inventory = deferred<ReturnType<typeof recoveryInventory>>();
      const confirmation = deferred<boolean>();
      if (phase === 'inventory') readRecovery.mockReturnValueOnce(inventory.promise);
      else requestConfirm.mockReturnValueOnce(confirmation.promise);
      fireEvent.click(await renderAndFindRestoreButton());
      if (phase === 'confirmation')
        await waitFor(() => expect(requestConfirm).toHaveBeenCalledTimes(1));
      await act(async () => {
        useAppStore.setState({
          currentProject: { projectId: '00002', name: 'Other', path: '/other', type: 'novel' },
        });
        setStoreState({});
        if (phase === 'inventory') inventory.resolve(recoveryInventory());
        else confirmation.resolve(true);
      });
      await screen.findByRole('button', { name: '恢复到此版本' });
      expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
      if (phase === 'inventory') expect(requestConfirm).not.toHaveBeenCalled();
    },
  );

  it('a new active run during preflight invalidates the action even if it ends before the read returns', async () => {
    setStoreState({});
    const inventory = deferred<ReturnType<typeof recoveryInventory>>();
    readRecovery.mockReturnValueOnce(inventory.promise);
    fireEvent.click(await renderAndFindRestoreButton());
    await act(async () => {
      setStoreState({ s1: { sessionId: 's1', phase: 'running', projectPath: PROJ, updatedAt: 1 } });
      setStoreState({});
      inventory.resolve(recoveryInventory());
    });
    await screen.findByRole('button', { name: '恢复到此版本' });
    expect(requestConfirm).not.toHaveBeenCalled();
    expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
  });

  it('changing the selected version while its inventory is pending prevents the old restore', async () => {
    setStoreState({});
    const inventory = deferred<ReturnType<typeof recoveryInventory>>();
    readRecovery.mockReturnValueOnce(inventory.promise);
    fireEvent.click(await renderAndFindRestoreButton());
    fireEvent.click(screen.getByRole('button', { name: '查看这个版本的改动' }));
    await act(async () => {
      inventory.resolve(recoveryInventory());
    });
    expect(requestConfirm).not.toHaveBeenCalled();
    expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
  });

  it('rejecting the single scope confirmation creates no restore or extra approval', async () => {
    setStoreState({});
    requestConfirm.mockResolvedValueOnce(false);
    fireEvent.click(await renderAndFindRestoreButton());
    await waitFor(() => expect(requestConfirm).toHaveBeenCalledTimes(1));
    expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
  });

  it('a restore IPC error is not described as a preflight failure or automatically retried', async () => {
    setStoreState({});
    apiMocks.gitRestoreVersion.mockRejectedValueOnce(new Error('possible-partial'));
    fireEvent.click(await renderAndFindRestoreButton());
    await waitFor(() =>
      expect(toastMocks.showToast).toHaveBeenCalledWith(
        expect.stringContaining('恢复结果尚未核实'),
        'error',
      ),
    );
    expect(apiMocks.gitRestoreVersion).toHaveBeenCalledTimes(1);
    expect(
      toastMocks.showToast.mock.calls.some((call) => String(call[0]).includes('恢复未开始')),
    ).toBe(false);
    expect(screen.getByRole('button', { name: '恢复到此版本' })).toBeDisabled();
  });

  it.each(['refused-before-checkout', 'protection-failed'] as const)(
    'shows %s as not restored and never reports success',
    async (state) => {
      setStoreState({});
      apiMocks.gitRestoreVersion.mockImplementationOnce(async (input) => ({
        version: 1,
        state,
        phase: 'drain',
        effect: 'none',
        projectPath: input.projectPath,
        actionId: input.actionId,
        selectedOid: input.targetOid,
        work: null,
        invalidation: { state: 'not-started' },
        reconcile: { state: 'not-started' },
        error: { code: 'unquiesced', detail: 'writer held' },
      }));
      fireEvent.click(await renderAndFindRestoreButton());
      await waitFor(() =>
        expect(toastMocks.showToast).toHaveBeenCalledWith(
          expect.stringContaining('尚未恢复文件'),
          'warning',
        ),
      );
      expect(toastMocks.showToast.mock.calls.some((call) => call[1] === 'success')).toBe(false);
      expect(screen.getByRole('button', { name: '恢复到此版本' })).toBeEnabled();
    },
  );

  it('retains an actual partial outcome across panel remount and refuses another restore click', async () => {
    setStoreState({});
    apiMocks.gitRestoreVersion.mockImplementationOnce(async (input) => ({
      ...restored(input),
      state: 'partial-or-unknown',
      phase: 'reconcile',
      effect: 'possible',
      reconcile: { state: 'failed', errorCode: 'reconcile-failed', totalFailures: 1 },
      error: { code: 'reconcile-failed', detail: 'source failed' },
    }));
    fireEvent.click(await renderAndFindRestoreButton());
    await waitFor(() => expect(useRestoreRequestStore.getState().entries[0]?.uncertain).toBe(true));
    expect(screen.getByText(/不要重复恢复/)).toBeInTheDocument();
    cleanup();
    const button = await renderAndFindRestoreButton();
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(apiMocks.gitRestoreVersion).toHaveBeenCalledTimes(1);
    expect(requestConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/\/protected\/manifest.json/)).toBeInTheDocument();
  });

  it('retains unknown status when the returned work is substituted', async () => {
    setStoreState({});
    apiMocks.gitRestoreVersion.mockImplementationOnce(async (input) => ({
      ...restored(input),
      work: { namespace: 'project', workId: 'other', registryId: '00001' },
    }));
    fireEvent.click(await renderAndFindRestoreButton());
    await waitFor(() => expect(useRestoreRequestStore.getState().entries[0]?.uncertain).toBe(true));
    expect(toastMocks.showToast.mock.calls.some((call) => call[1] === 'success')).toBe(false);
  });

  it('saves the real debounced editor text through CAS before the single restore call', async () => {
    setStoreState({});
    const path = `${PROJ}/chapter.md`;
    useAppStore.getState().openFile(path, 'chapter.md', 'saved');
    const writeFile = vi.fn(
      async (_path: string, _text: string, _expected?: string | null) => true,
    );
    ((window.closureDesktop! as any).fs = {
      ...((window.closureDesktop! as any).fs ?? {}),
      ...{ writeFile },
    }),
      window.closureDesktop!;
    const unregister = registerEditorContentFlush(() => {
      const state = useAppStore.getState();
      if (state.openFiles[0]?.content === 'saved')
        state.updateFileContent(path, 'latest keystroke');
    });
    try {
      fireEvent.click(await renderAndFindRestoreButton());
      await waitFor(() => expect(apiMocks.gitRestoreVersion).toHaveBeenCalledTimes(1));
      expect(writeFile).toHaveBeenCalledExactlyOnceWith(path, 'latest keystroke', 'saved');
      expect(writeFile.mock.invocationCallOrder[0]).toBeLessThan(
        apiMocks.gitRestoreVersion.mock.invocationCallOrder[0],
      );
      expect(requestConfirm).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().openFiles[0]?.savedContent).toBe('latest keystroke');
    } finally {
      unregister();
    }
  });

  it.each(['conflict', 'exception'] as const)(
    'retains exact dirty text and dispatches zero restore on a save %s',
    async (failure) => {
      setStoreState({});
      const path = `${PROJ}/chapter.md`;
      useAppStore.getState().openFile(path, 'chapter.md', 'saved');
      useAppStore.getState().updateFileContent(path, 'author text');
      ((window.closureDesktop! as any).fs = {
        ...((window.closureDesktop! as any).fs ?? {}),
        ...{
          writeFile: vi.fn(async () => {
            if (failure === 'exception') throw new Error('disk unavailable');
            return false;
          }),
        },
      }),
        window.closureDesktop!;
      fireEvent.click(await renderAndFindRestoreButton());
      await waitFor(() =>
        expect(toastMocks.showToast).toHaveBeenCalledWith(
          expect.stringContaining('当前编辑未能全部保存'),
          'error',
        ),
      );
      expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
      expect(useAppStore.getState().openFiles[0]).toMatchObject({
        path,
        content: 'author text',
        savedContent: 'saved',
      });
      expect(screen.getByRole('button', { name: '恢复到此版本' })).toBeTruthy();
    },
  );

  it('joins the real chapter-metadata save boundary instead of treating text tabs alone as saved', async () => {
    setStoreState({});
    useAppStore.setState({ chaptersMetaPending: true });
    Object.assign(window.closureDesktop!, {
      saveNovelChapters: vi.fn(async () => ({ ok: false, error: 'metadata save failed' })),
    });
    // This is the existing structured save owner, not a fabricated flush result.
    const original = useAppStore.getState().flushChaptersMeta;
    useAppStore.setState({
      flushChaptersMeta: async () => ({ ok: false, error: 'metadata save failed' }),
    });
    try {
      fireEvent.click(await renderAndFindRestoreButton());
      await waitFor(() =>
        expect(toastMocks.showToast).toHaveBeenCalledWith(
          expect.stringContaining('当前编辑未能全部保存'),
          'error',
        ),
      );
      expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
      expect(useAppStore.getState().chaptersMetaPending).toBe(true);
    } finally {
      useAppStore.setState({ flushChaptersMeta: original, chaptersMetaPending: false });
    }
  });

  it.each(['project', 'run'] as const)(
    'a %s change during the actual save invalidates restore even after the change is reversed',
    async (change) => {
      setStoreState({});
      const path = `${PROJ}/chapter.md`;
      useAppStore.getState().openFile(path, 'chapter.md', 'saved');
      useAppStore.getState().updateFileContent(path, 'author text');
      const pending = deferred<boolean>();
      const writeFile = vi.fn(() => pending.promise);
      ((window.closureDesktop! as any).fs = {
        ...((window.closureDesktop! as any).fs ?? {}),
        ...{ writeFile },
      }),
        window.closureDesktop!;
      fireEvent.click(await renderAndFindRestoreButton());
      await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
      await act(async () => {
        if (change === 'project') {
          useAppStore.setState({
            currentProject: { projectId: '00002', name: 'B', path: '/other', type: 'novel' },
          });
          useAppStore.setState({
            currentProject: { projectId: '00001', name: 'P', path: PROJ, type: 'novel' },
          });
        } else {
          useAppStore.setState({
            agentRunStates: {
              s1: { sessionId: 's1', phase: 'running', projectPath: PROJ, updatedAt: 1 },
            },
          } as never);
          useAppStore.setState({ agentRunStates: {} });
        }
        pending.resolve(true);
      });
      expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
    },
  );

  it('flushes close-save participants and pending debounced edits via flushAllBeforeSaveOrCommit before restore, and blocks restore on participant or pending-edit failure', async () => {
    setStoreState({});
    const events: string[] = [];
    const unregisterParticipant = registerCloseSaveParticipant('test.settingCard', {
      labelKey: 'setting.title',
      prepare: async () => {
        events.push('participant-flushed');
      },
      discard: () => {},
    });
    const unregisterPending = registerPendingEdit(
      async () => {
        events.push('pending-edit-flushed');
      },
      { id: 'test-outline-debounce', labelKey: 'outline.title' },
    );
    apiMocks.gitRestoreVersion.mockImplementationOnce(async (input) => {
      events.push('restore-called');
      return restored(input);
    });
    try {
      fireEvent.click(await renderAndFindRestoreButton());
      await waitFor(() => expect(apiMocks.gitRestoreVersion).toHaveBeenCalledTimes(1));
      expect(events).toEqual(['participant-flushed', 'pending-edit-flushed', 'restore-called']);
    } finally {
      unregisterParticipant();
      unregisterPending();
    }

    // Participant failure must block restore
    cleanup();
    apiMocks.gitRestoreVersion.mockClear();
    toastMocks.showToast.mockClear();
    const unregisterFailingParticipant = registerCloseSaveParticipant('test.failingParticipant', {
      labelKey: 'setting.title',
      prepare: async () => {
        throw new Error('setting card flush failed');
      },
      discard: () => {},
    });
    try {
      fireEvent.click(await renderAndFindRestoreButton());
      await waitFor(() =>
        expect(toastMocks.showToast).toHaveBeenCalledWith(
          expect.stringContaining('当前编辑未能全部保存'),
          'error',
        ),
      );
      expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
    } finally {
      unregisterFailingParticipant();
    }

    // Pending-edit flusher failure must also block restore
    cleanup();
    apiMocks.gitRestoreVersion.mockClear();
    toastMocks.showToast.mockClear();
    const unregisterFailingPending = registerPendingEdit(
      async () => {
        throw new Error('outline debounce save failed');
      },
      { id: 'test-failing-pending', labelKey: 'outline.title' },
    );
    try {
      fireEvent.click(await renderAndFindRestoreButton());
      await waitFor(() =>
        expect(toastMocks.showToast).toHaveBeenCalledWith(
          expect.stringContaining('当前编辑未能全部保存'),
          'error',
        ),
      );
      expect(apiMocks.gitRestoreVersion).not.toHaveBeenCalled();
    } finally {
      unregisterFailingPending();
    }
  });
});
