import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FocusedRepairCommitResult,
  FocusedRepairPreviewResult,
  FocusedRepairUndoResult,
  FocusedStateRepairDesktopApi,
} from '@closure/shared-contracts';
import { FocusedRepairSection } from '../src/features/source-updates/FocusedRepairSection';
import { SourceUpdatesWorkspace } from '../src/features/source-updates/SourceUpdatesWorkspace';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useSourceUpdatesStore } from '../src/shared/store/sourceUpdatesStore';

const PROJECT = { projectId: '00001', path: '/work', name: 'Novel', type: 'novel' as const };
const BASE_SHA = 'a'.repeat(64);
const AFTER_SHA = 'b'.repeat(64);
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makePreviewSuccess(
  attempts: 1 | 2 = 1,
): Extract<FocusedRepairPreviewResult, { ok: true }> {
  return {
    ok: true,
    proposalId: 'prop-1',
    chapterId: 'chapter-1',
    episodeId: 'ep-1',
    baseWorldSha256: BASE_SHA,
    attempts,
    summary: 'Sync Lin location and mood from chapter 1',
    expiresAtMs: Date.now() + 60_000,
    diffs: [
      {
        id: 'diff-1',
        subjectId: 'character:lin',
        subjectName: '林晚',
        axis: 'physical',
        sliceId: 'ep-1:10',
        storyTime: 10,
        path: '/location',
        op: 'replace',
        beforeValue: '城门',
        afterValue: '酒馆',
        rationale: '正文写明主角已抵达酒馆',
      },
      {
        id: 'diff-2',
        subjectId: 'character:lin',
        subjectName: '林晚',
        axis: 'emotional',
        sliceId: 'ep-1:10',
        storyTime: 10,
        path: '/mood',
        op: 'replace',
        beforeValue: undefined,
        afterValue: '警惕',
        rationale: '察觉异常后转为警惕',
      },
    ],
  };
}

function makeCommitSuccess(appliedCount = 1): Extract<FocusedRepairCommitResult, { ok: true }> {
  return {
    ok: true,
    undoToken: 'undo-1',
    chapterId: 'chapter-1',
    appliedCount,
    beforeWorldSha256: BASE_SHA,
    afterWorldSha256: AFTER_SHA,
    affectedSubjectIds: ['character:lin'],
    undoExpiresAtMs: Date.now() + 120_000,
  };
}

function makeUndoSuccess(): Extract<FocusedRepairUndoResult, { ok: true }> {
  return { ok: true, chapterId: 'chapter-1', restoredWorldSha256: BASE_SHA };
}

const repairApi = {
  previewFocusedRepair: vi.fn(),
  commitFocusedRepair: vi.fn(),
  undoFocusedRepair: vi.fn(),
} satisfies FocusedStateRepairDesktopApi;

function renderSection(overrides?: {
  projectPath?: string;
  projectId?: string;
  chapterId?: string;
  isSandbox?: boolean;
  onWorldMutated?: () => void;
}) {
  return render(
    <FocusedRepairSection
      projectPath={overrides?.projectPath ?? PROJECT.path}
      projectId={overrides?.projectId ?? PROJECT.projectId}
      chapterId={overrides?.chapterId ?? 'chapter-1'}
      isSandbox={overrides?.isSandbox ?? false}
      locale="zh-CN"
      onWorldMutated={overrides?.onWorldMutated}
    />,
  );
}

function expandAndType(value: string) {
  fireEvent.click(screen.getByRole('button', { name: tZh('sourceUpdates.focusedRepair.title') }));
  const input = screen.getByRole('textbox', {
    name: tZh('sourceUpdates.focusedRepair.instructionLabel'),
  });
  fireEvent.change(input, { target: { value } });
  return input;
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.resetAllMocks();
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: PROJECT, resolvedLocale: 'zh-CN' });
  useAppStore.setState({
    novelChapters: [
      {
        id: 'chapter-1',
        title: '第一章',
        sortOrder: 0,
        status: 'draft',
        sections: [{ id: 'sec-1', sortOrder: 0, contentFile: 'chapters/chapter-1.md' }],
      },
    ],
  });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: {
      chapter: { ...repairApi },
      system: {
        inspectSourceUpdates: vi.fn().mockResolvedValue({
          projectPath: PROJECT.path,
          work: { namespace: 'project', registryId: '00001', workId: 'w-1' },
          checkedAtMs: 1,
          items: [],
        }),
        findNativeSourceUpdates: vi.fn().mockResolvedValue({ items: [] }),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  useSourceUpdatesStore.getState().closeSourceUpdates();
  useAppStore.setState({ currentProject: null });
  Reflect.deleteProperty(window, 'closureDesktop');
  vi.unstubAllGlobals();
});

describe('FocusedRepairSection behavior', () => {
  it('is collapsed and silent by default with zero IPC calls on mount', () => {
    renderSection();
    const trigger = screen.getByRole('button', { name: tZh('sourceUpdates.focusedRepair.title') });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('focused-repair-instruction-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('focused-repair-error-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('focused-repair-committed-notice')).not.toBeInTheDocument();
    expect(repairApi.previewFocusedRepair).not.toHaveBeenCalled();
    expect(repairApi.commitFocusedRepair).not.toHaveBeenCalled();
    expect(repairApi.undoFocusedRepair).not.toHaveBeenCalled();
  });

  it('completes preview -> subset selection -> zero-trust commit -> one-click undo', async () => {
    const pendingPreview = deferred<FocusedRepairPreviewResult>();
    repairApi.previewFocusedRepair.mockReturnValueOnce(pendingPreview.promise);
    repairApi.commitFocusedRepair.mockResolvedValueOnce(makeCommitSuccess(1));
    repairApi.undoFocusedRepair.mockResolvedValueOnce(makeUndoSuccess());
    const onWorldMutated = vi.fn();

    renderSection({ onWorldMutated });
    fireEvent.click(screen.getByRole('button', { name: tZh('sourceUpdates.focusedRepair.title') }));
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    const previewBtn = screen.getByTestId('focused-repair-preview-btn');
    expect(previewBtn).toBeDisabled();

    fireEvent.change(
      screen.getByRole('textbox', { name: tZh('sourceUpdates.focusedRepair.instructionLabel') }),
      { target: { value: '把林晚位置改为酒馆，并记录警惕情绪' } },
    );
    expect(previewBtn).toBeEnabled();
    fireEvent.click(previewBtn);

    expect(screen.getByTestId('focused-repair-running-notice')).toBeInTheDocument();
    expect(repairApi.previewFocusedRepair).toHaveBeenCalledExactlyOnceWith({
      projectPath: PROJECT.path,
      chapterId: 'chapter-1',
      instruction: '把林晚位置改为酒馆，并记录警惕情绪',
    });
    expect(repairApi.previewFocusedRepair.mock.calls[0]?.[0]?.targetAxes).toBeUndefined();

    await act(async () => {
      pendingPreview.resolve(makePreviewSuccess(2));
    });

    const previewArea = await screen.findByTestId('focused-repair-preview');
    expect(
      within(previewArea).getByText(tZh('sourceUpdates.focusedRepair.attemptsNote', { n: 2 })),
    ).toBeInTheDocument();
    expect(within(previewArea).getByText('城门')).toBeInTheDocument();
    expect(within(previewArea).getByText('酒馆')).toBeInTheDocument();
    expect(
      within(previewArea).getByText(tZh('sourceUpdates.focusedRepair.emptyValue')),
    ).toBeInTheDocument();

    const diff2Card = screen.getByTestId('focused-repair-diff-diff-2');
    fireEvent.click(within(diff2Card).getByRole('checkbox'));
    expect(diff2Card).toHaveAttribute('data-selected', 'false');

    fireEvent.click(screen.getByTestId('focused-repair-commit-btn'));
    await waitFor(() => expect(repairApi.commitFocusedRepair).toHaveBeenCalledTimes(1));
    expect(repairApi.commitFocusedRepair).toHaveBeenCalledExactlyOnceWith({
      projectPath: PROJECT.path,
      proposalId: 'prop-1',
      expectedBaseWorldSha256: BASE_SHA,
      selectedDiffIds: ['diff-1'],
    });
    expect(onWorldMutated).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('focused-repair-committed-notice')).toHaveTextContent(
      tZh('sourceUpdates.focusedRepair.committedNotice', { n: 1 }),
    );

    fireEvent.click(screen.getByTestId('focused-repair-undo-btn'));
    await waitFor(() => expect(repairApi.undoFocusedRepair).toHaveBeenCalledTimes(1));
    expect(repairApi.undoFocusedRepair).toHaveBeenCalledExactlyOnceWith({
      projectPath: PROJECT.path,
      undoToken: 'undo-1',
      expectedAfterWorldSha256: AFTER_SHA,
    });
    expect(onWorldMutated).toHaveBeenCalledTimes(2);
    expect(await screen.findByTestId('focused-repair-undone-notice')).toBeInTheDocument();
  });

  it('handles CAS conflict by clearing stale proposal and offering re-preview', async () => {
    repairApi.previewFocusedRepair
      .mockResolvedValueOnce(makePreviewSuccess(1))
      .mockResolvedValueOnce(makePreviewSuccess(1));
    repairApi.commitFocusedRepair.mockResolvedValueOnce({
      ok: false,
      code: 'cas_conflict',
      reason: 'world state changed concurrently',
    });

    renderSection();
    expandAndType('同步酒馆位置');
    fireEvent.click(screen.getByTestId('focused-repair-preview-btn'));
    await screen.findByTestId('focused-repair-preview');

    fireEvent.click(screen.getByTestId('focused-repair-commit-btn'));
    const banner = await screen.findByTestId('focused-repair-error-banner');
    expect(banner).toHaveTextContent(tZh('sourceUpdates.focusedRepair.errors.cas_conflict'));
    expect(screen.queryByTestId('focused-repair-preview')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('focused-repair-repreview-btn'));
    await screen.findByTestId('focused-repair-preview');
    expect(repairApi.previewFocusedRepair).toHaveBeenCalledTimes(2);
  });

  it('shows warning banners for zero_effective_change, rating_track_blocked, and undo_cas_conflict', async () => {
    repairApi.previewFocusedRepair
      .mockResolvedValueOnce({ ok: false, code: 'zero_effective_change', reason: 'no diff' })
      .mockResolvedValueOnce({ ok: false, code: 'rating_track_blocked', reason: 'blocked' })
      .mockResolvedValueOnce(makePreviewSuccess(1));
    repairApi.commitFocusedRepair.mockResolvedValueOnce(makeCommitSuccess(2));
    repairApi.undoFocusedRepair.mockResolvedValueOnce({
      ok: false,
      code: 'undo_cas_conflict',
      reason: 'world changed',
    });

    renderSection();
    expandAndType('核对主角状态');
    fireEvent.click(screen.getByTestId('focused-repair-preview-btn'));
    expect(await screen.findByTestId('focused-repair-error-banner')).toHaveTextContent(
      tZh('sourceUpdates.focusedRepair.errors.zero_effective_change'),
    );

    fireEvent.click(screen.getByTestId('focused-repair-preview-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('focused-repair-error-banner')).toHaveTextContent(
        tZh('sourceUpdates.focusedRepair.errors.rating_track_blocked'),
      ),
    );
    expect(screen.queryByTestId('focused-repair-repreview-btn')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('focused-repair-preview-btn'));
    await screen.findByTestId('focused-repair-preview');
    fireEvent.click(screen.getByTestId('focused-repair-commit-btn'));
    await screen.findByTestId('focused-repair-committed-notice');

    fireEvent.click(screen.getByTestId('focused-repair-undo-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('focused-repair-error-banner')).toHaveTextContent(
        tZh('sourceUpdates.focusedRepair.errors.undo_cas_conflict'),
      ),
    );
    expect(screen.queryByTestId('focused-repair-committed-notice')).not.toBeInTheDocument();
  });

  it('locks controls and renders read-only notice in 00000 sandbox showcase mode', () => {
    renderSection({ projectPath: '/sandbox/00000', projectId: '00000', isSandbox: true });
    fireEvent.click(screen.getByRole('button', { name: tZh('sourceUpdates.focusedRepair.title') }));
    expect(screen.getByTestId('focused-repair-sandbox-notice')).toHaveTextContent(
      tZh('sourceUpdates.focusedRepair.sandboxReadonly'),
    );
    expect(
      screen.getByRole('textbox', { name: tZh('sourceUpdates.focusedRepair.instructionLabel') }),
    ).toBeDisabled();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.getByTestId('focused-repair-preview-btn')).toBeDisabled();
    expect(repairApi.previewFocusedRepair).not.toHaveBeenCalled();
  });

  it('discards late preview results across chapter switch and project A -> B -> A switch', async () => {
    const firstPending = deferred<FocusedRepairPreviewResult>();
    const secondPending = deferred<FocusedRepairPreviewResult>();
    repairApi.previewFocusedRepair
      .mockReturnValueOnce(firstPending.promise)
      .mockReturnValueOnce(secondPending.promise);

    const { rerender } = renderSection();
    expandAndType('第一章修正');
    fireEvent.click(screen.getByTestId('focused-repair-preview-btn'));

    rerender(
      <FocusedRepairSection
        projectPath={PROJECT.path}
        projectId={PROJECT.projectId}
        chapterId="chapter-2"
        isSandbox={false}
        locale="zh-CN"
      />,
    );
    await act(async () => {
      firstPending.resolve(makePreviewSuccess(1));
    });
    expect(screen.queryByTestId('focused-repair-preview')).not.toBeInTheDocument();

    fireEvent.change(
      screen.getByRole('textbox', { name: tZh('sourceUpdates.focusedRepair.instructionLabel') }),
      { target: { value: '第二章修正' } },
    );
    fireEvent.click(screen.getByTestId('focused-repair-preview-btn'));
    act(() => {
      useAppStore.setState({
        currentProject: { ...PROJECT, projectId: '00002', path: '/other' },
      });
      useAppStore.setState({ currentProject: PROJECT });
    });
    await act(async () => {
      secondPending.resolve(makePreviewSuccess(1));
    });
    expect(screen.queryByTestId('focused-repair-preview')).not.toBeInTheDocument();
  });

  it('clears the undo banner immediately when switching chapters', async () => {
    repairApi.previewFocusedRepair.mockResolvedValueOnce(makePreviewSuccess(1));
    repairApi.commitFocusedRepair.mockResolvedValueOnce(makeCommitSuccess(1));

    const { rerender } = renderSection();
    expandAndType('修正状态');
    fireEvent.click(screen.getByTestId('focused-repair-preview-btn'));
    await screen.findByTestId('focused-repair-preview');
    fireEvent.click(screen.getByTestId('focused-repair-commit-btn'));
    await screen.findByTestId('focused-repair-committed-notice');

    rerender(
      <FocusedRepairSection
        projectPath={PROJECT.path}
        projectId={PROJECT.projectId}
        chapterId="chapter-2"
        isSandbox={false}
        locale="zh-CN"
      />,
    );
    expect(screen.queryByTestId('focused-repair-committed-notice')).not.toBeInTheDocument();
  });

  it('lazily mounts inside SourceUpdatesWorkspace source detail tab and remains collapsed', async () => {
    useSourceUpdatesStore.getState().showSourceUpdates('detail', 'chapter-1');
    render(<SourceUpdatesWorkspace />);
    const section = await screen.findByTestId('focused-repair-section');
    const trigger = within(section).getByRole('button', {
      name: tZh('sourceUpdates.focusedRepair.title'),
    });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(repairApi.previewFocusedRepair).not.toHaveBeenCalled();
  });
});
