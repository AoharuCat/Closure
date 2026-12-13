// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GitBranchListResult,
  GitBranchSwitchInput,
  GitBranchSwitchResult,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { TimelinePanel } from '../src/features/timeline/TimelinePanel';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { registerCloseSaveParticipant } from '../src/shared/hooks/closeSaveParticipants';
import { registerPendingEdit } from '../src/shared/store/pendingEditCoordinator';

const PROJ_PATH = 'C:/fixture/timeline-flush-guard';

function makeBranchList(activeBranch: string): GitBranchListResult {
  return {
    currentBranch: activeBranch,
    branches: [
      {
        name: 'main',
        headOid: '1111111111111111111111111111111111111111',
        isCurrent: activeBranch === 'main',
        isIfBranch: false,
        displayLabel: '主线剧情 (main)',
      },
      {
        name: 'if/dark-route',
        headOid: '2222222222222222222222222222222222222222',
        isCurrent: activeBranch === 'if/dark-route',
        isIfBranch: true,
        displayLabel: 'if/dark-route',
      },
    ],
  };
}

describe('TimelinePanel — handleCheckout & handleCreateBranch flush failure / pending edit guards', () => {
  const initialAppState = useAppStore.getState();
  let switchBranchSpy: ReturnType<
    typeof vi.fn<(input: GitBranchSwitchInput) => Promise<GitBranchSwitchResult>>
  >;
  let writeFileSpy: ReturnType<
    typeof vi.fn<(path: string, content: string, expected?: string | null) => Promise<boolean>>
  >;
  let requestConfirmSpy: ReturnType<typeof vi.fn>;
  let discardUnsavedSpy: ReturnType<typeof vi.fn>;
  let reloadAfterCheckoutSpy: ReturnType<typeof vi.fn>;
  let activeBranch = 'main';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    activeBranch = 'main';

    switchBranchSpy = vi.fn(async (input: GitBranchSwitchInput): Promise<GitBranchSwitchResult> => {
      const target =
        input.ensureIfPrefix && !input.branchName.startsWith('if/')
          ? `if/${input.branchName}`
          : input.branchName;
      activeBranch = target;
      return {
        ok: true,
        projectPath: input.projectPath,
        previousBranch: 'main',
        currentBranch: target,
        createdBranch: Boolean(input.createIfMissing),
        autoSavedPreOid: 'aaaaaaa',
        headOid: '1111111111111111111111111111111111111111',
        reconciled: true,
      };
    });
    writeFileSpy = vi.fn(async () => true);
    requestConfirmSpy = vi.fn(async () => true);
    discardUnsavedSpy = vi.fn();
    reloadAfterCheckoutSpy = vi.fn(async () => undefined);

    useToastStore.setState({ toasts: [] });
    useConfirmStore.setState({ requestConfirm: requestConfirmSpy } as never);
    useAppStore.setState(initialAppState, true);
    useAppStore.setState({
      currentProject: {
        projectId: '00088',
        name: 'Branch Flush Guard Book',
        path: PROJ_PATH,
        type: 'novel',
      },
      agentRunStates: {},
      resolvedLocale: 'zh-CN',
      openFiles: [],
      chaptersMetaPending: false,
      discardUnsavedChangesForGitCheckout: discardUnsavedSpy,
      reloadProjectAfterGitCheckout: reloadAfterCheckoutSpy,
    } as never);

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      git: {
        gitIsRepo: vi.fn(async () => true),
        gitLog: vi.fn(async () => [
          {
            oid: '1111111111111111111111111111111111111111',
            parents: [],
            message: '初始提交',
            author: 'Closure',
            timestamp: Math.floor(Date.now() / 1000),
          },
        ]),
        gitListBranches: vi.fn(async (_dir: string, opts?: { detailed?: boolean }) =>
          opts?.detailed ? makeBranchList(activeBranch) : ['main', 'if/dark-route'],
        ),
        gitCurrentBranch: vi.fn(async () => activeBranch),
        gitCommitDiff: vi.fn(async () => []),
        gitSwitchBranch: switchBranchSpy,
        gitStatusCount: vi.fn(async () => 0),
      },
      fs: {
        writeFile: writeFileSpy,
      },
      agent: {
        onToolEvent: vi.fn(() => () => {}),
      },
    };
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialAppState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderTimeline() {
    render(
      <ClosureFluentProvider>
        <TimelinePanel />
      </ClosureFluentProvider>,
    );
    return (await screen.findByTestId('timeline-branch-select')) as HTMLSelectElement;
  }

  it('handleCheckout aborts without calling gitSwitchBranch or discarding edits when dirty file flush fails', async () => {
    const filePath = `${PROJ_PATH}/chapters/ch-1.md`;
    useAppStore.getState().openFile(filePath, 'ch-1.md', 'saved-content');
    useAppStore.getState().updateFileContent(filePath, 'unsaved-author-prose');
    writeFileSpy.mockResolvedValueOnce(false); // CAS conflict / save failure

    const participantDiscard = vi.fn();
    const unregisterParticipant = registerCloseSaveParticipant('test.checkout.dirtyFail', {
      labelKey: 'setting.title',
      prepare: async () => {},
      discard: participantDiscard,
    });

    try {
      const branchSelect = await renderTimeline();
      fireEvent.change(branchSelect, { target: { value: 'if/dark-route' } });

      await waitFor(() => {
        const toasts = useToastStore.getState().toasts;
        expect(
          toasts.some((item) => item.level === 'error' && item.message.includes('切换分支失败')),
        ).toBe(true);
      });
      expect(switchBranchSpy).not.toHaveBeenCalled();
      expect(participantDiscard).not.toHaveBeenCalled();
      expect(discardUnsavedSpy).not.toHaveBeenCalled();
      expect(reloadAfterCheckoutSpy).not.toHaveBeenCalled();
      expect(useAppStore.getState().openFiles[0]).toMatchObject({
        path: filePath,
        content: 'unsaved-author-prose',
        savedContent: 'saved-content',
      });
    } finally {
      unregisterParticipant();
    }
  });

  it('handleCheckout aborts without discarding when close-save participant or pending-edit flush fails or unsaved edits remain', async () => {
    // 1. Participant failure
    const participantDiscard = vi.fn();
    const unregisterFailPart = registerCloseSaveParticipant('test.checkout.partFail', {
      labelKey: 'setting.title',
      prepare: async () => {
        throw new Error('card save failed');
      },
      discard: participantDiscard,
    });
    try {
      const branchSelect = await renderTimeline();
      fireEvent.change(branchSelect, { target: { value: 'if/dark-route' } });
      await waitFor(() => {
        expect(
          useToastStore
            .getState()
            .toasts.some(
              (item) => item.level === 'error' && item.message.includes('当前编辑未能全部保存'),
            ),
        ).toBe(true);
      });
      expect(switchBranchSpy).not.toHaveBeenCalled();
      expect(participantDiscard).not.toHaveBeenCalled();
      expect(discardUnsavedSpy).not.toHaveBeenCalled();
    } finally {
      unregisterFailPart();
    }

    // 2. Pending-edit failure
    cleanup();
    useToastStore.setState({ toasts: [] });
    const unregisterFailPending = registerPendingEdit(
      async () => {
        throw new Error('outline pending flush failed');
      },
      { id: 'test.checkout.pendingFail', labelKey: 'outline.title' },
    );
    try {
      const branchSelect = await renderTimeline();
      fireEvent.change(branchSelect, { target: { value: 'if/dark-route' } });
      await waitFor(() => {
        expect(
          useToastStore
            .getState()
            .toasts.some(
              (item) => item.level === 'error' && item.message.includes('当前编辑未能全部保存'),
            ),
        ).toBe(true);
      });
      expect(switchBranchSpy).not.toHaveBeenCalled();
      expect(discardUnsavedSpy).not.toHaveBeenCalled();
    } finally {
      unregisterFailPending();
    }

    // 3. Lingering unsaved project changes (hasUnsavedProjectChanges() stays true after flush resolves cleanly)
    cleanup();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      chaptersMetaPending: true,
      flushDirty: async () => ({ failed: [] }),
    } as never);
    const branchSelect = await renderTimeline();
    fireEvent.change(branchSelect, { target: { value: 'if/dark-route' } });
    await waitFor(() => {
      expect(
        useToastStore
          .getState()
          .toasts.some(
            (item) => item.level === 'error' && item.message.includes('仍有未保存的编辑'),
          ),
      ).toBe(true);
    });
    expect(switchBranchSpy).not.toHaveBeenCalled();
    expect(discardUnsavedSpy).not.toHaveBeenCalled();
  });

  it('handleCreateBranch aborts without calling gitSwitchBranch or discarding edits when flush fails or pending edits remain', async () => {
    const filePath = `${PROJ_PATH}/chapters/ch-2.md`;
    useAppStore.getState().openFile(filePath, 'ch-2.md', 'old-text');
    useAppStore.getState().updateFileContent(filePath, 'fresh-draft-before-branch');
    writeFileSpy.mockRejectedValueOnce(new Error('disk full'));

    const participantDiscard = vi.fn();
    const unregisterParticipant = registerCloseSaveParticipant('test.createBranch.dirtyFail', {
      labelKey: 'setting.title',
      prepare: async () => {},
      discard: participantDiscard,
    });

    try {
      await renderTimeline();
      fireEvent.click(screen.getByTestId('timeline-header-create-if-btn'));
      const slugInput = (await screen.findByTestId('timeline-if-branch-input')) as HTMLInputElement;
      fireEvent.change(slugInput, { target: { value: 'alt-ending' } });
      fireEvent.click(screen.getByTestId('timeline-if-branch-submit'));

      await waitFor(() => {
        const toasts = useToastStore.getState().toasts;
        expect(
          toasts.some((item) => item.level === 'error' && item.message.includes('创建分支失败')),
        ).toBe(true);
      });
      expect(switchBranchSpy).not.toHaveBeenCalled();
      expect(participantDiscard).not.toHaveBeenCalled();
      expect(discardUnsavedSpy).not.toHaveBeenCalled();
      expect(reloadAfterCheckoutSpy).not.toHaveBeenCalled();
      // Unsaved chapter draft and typed branch input both stay intact
      expect(useAppStore.getState().openFiles[0]).toMatchObject({
        path: filePath,
        content: 'fresh-draft-before-branch',
        savedContent: 'old-text',
      });
      expect(screen.getByTestId('timeline-if-branch-input')).toBeInTheDocument();
    } finally {
      unregisterParticipant();
    }

    // Lingering pending edit (isDirty() remains true after flush) must also abort handleCreateBranch
    cleanup();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({ openFiles: [] } as never);
    const unregisterPending = registerPendingEdit(async () => {}, {
      id: 'test.createBranch.lingeringPending',
      labelKey: 'outline.title',
      isDirty: () => true,
    });

    try {
      await renderTimeline();
      fireEvent.click(screen.getByTestId('timeline-header-create-if-btn'));
      fireEvent.change(await screen.findByTestId('timeline-if-branch-input'), {
        target: { value: 'branch-2' },
      });
      fireEvent.click(screen.getByTestId('timeline-if-branch-submit'));

      await waitFor(() => {
        expect(
          useToastStore
            .getState()
            .toasts.some(
              (item) => item.level === 'error' && item.message.includes('仍有未保存的编辑'),
            ),
        ).toBe(true);
      });
      expect(switchBranchSpy).not.toHaveBeenCalled();
      expect(discardUnsavedSpy).not.toHaveBeenCalled();
    } finally {
      unregisterPending();
    }
  });

  it('allows handleCheckout to proceed and reload when flushAllBeforeSaveOrCommit succeeds cleanly', async () => {
    const filePath = `${PROJ_PATH}/chapters/ch-3.md`;
    useAppStore.getState().openFile(filePath, 'ch-3.md', 'v1');
    useAppStore.getState().updateFileContent(filePath, 'v2-saved');
    writeFileSpy.mockResolvedValueOnce(true);

    const branchSelect = await renderTimeline();
    fireEvent.change(branchSelect, { target: { value: 'if/dark-route' } });

    await waitFor(() => expect(switchBranchSpy).toHaveBeenCalledTimes(1));
    expect(writeFileSpy).toHaveBeenCalledWith(filePath, 'v2-saved', 'v1');
    expect(writeFileSpy.mock.invocationCallOrder[0]).toBeLessThan(
      switchBranchSpy.mock.invocationCallOrder[0],
    );
    expect(discardUnsavedSpy).toHaveBeenCalledWith(PROJ_PATH);
    expect(reloadAfterCheckoutSpy).toHaveBeenCalledWith(PROJ_PATH);
  });
});
