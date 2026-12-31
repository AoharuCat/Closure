import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WritingChapterSidebar } from '../src/features/writing/WritingChapterSidebar';
import { ChainOutcome } from '../src/features/writing/ChainOutcome';
import { ChainSessionBar } from '../src/features/writing/ChainSessionBar';
import { entryDurationMs } from '../src/features/writing/chainTimelineView';
import { sanitizeCraftGuideSummary } from '../src/features/craft/CraftGuidesView';
import { formatChildHeaderRole } from '../src/shared/store/agentRoleLabel';
import { useSafeDeleteStore } from '../src/features/safe-delete';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';
import type { ChainRunState } from '../src/shared/store/chainStreamBuffer';

const CHAPTERS = [
  { id: 'ch-1', title: '第一章', sortOrder: 0, sections: [] },
  { id: 'ch-2', title: '第二章', sortOrder: 1, sections: [] },
];

function makeRun(sessionId: string, over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId,
    status: 'error',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: 1,
    ...over,
  };
}

afterEach(() => {
  cleanup();
  __clearAgentEventTracks();
  vi.restoreAllMocks();
});

describe('Writing and UI polish regressions', () => {
  it('WritingChapterSidebar exposes safe-delete, rollback-latest (latest only), and trash actions', async () => {
    const openSafeDelete = vi.fn();
    const openChapterRollback = vi.fn();
    const openTrashDrawer = vi.fn();
    const prev = useSafeDeleteStore.getState();
    useSafeDeleteStore.setState({ openSafeDelete, openChapterRollback, openTrashDrawer } as any);
    try {
      render(
        <WritingChapterSidebar
          projectPath="/proj-1"
          novelChapters={CHAPTERS as any}
          chapterPositionMap={new Map()}
          writingChapterId="ch-1"
          chapterDerivationByChapter={{}}
          chapterStorySyncDrafts={{}}
          observedPaused={false}
          chaptersTitle="Chapters"
          chaptersHint="Hint"
          staleLabel="Stale"
          storySyncDraftLabel="Draft"
          sourcesLabel="Sources"
          batchSyncTooltip="Batch"
          formatUnnamedChapter={(id) => id}
          onOpenChapter={vi.fn()}
          onOpenStorySyncDraft={vi.fn()}
          onShowChapterSources={vi.fn()}
          onShowBatchSources={vi.fn()}
        />,
      );

      const menuBtn = screen.getByTestId('writing-chapter-menu-btn-ch-1');
      expect(menuBtn.getAttribute('aria-label')).not.toBe('workspace.moreActions');
      expect(menuBtn.getAttribute('aria-label')).toBeTruthy();
      fireEvent.click(menuBtn);
      expect(await screen.findByTestId('writing-chapter-ctx-safe-delete')).toBeTruthy();
      expect(screen.queryByTestId('writing-chapter-ctx-rollback-latest')).toBeNull();
      expect(screen.getByTestId('writing-chapter-ctx-open-trash')).toBeTruthy();
      fireEvent.click(screen.getByTestId('writing-chapter-ctx-safe-delete'));
      expect(openSafeDelete).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: '/proj-1',
          target: expect.objectContaining({ kind: 'chapter', id: 'ch-1' }),
          isIntermediateChapter: true,
        }),
      );

      const latestRow = document.querySelector('[data-writing-chapter-id="ch-2"]')!;
      fireEvent.contextMenu(latestRow);
      fireEvent.click(await screen.findByTestId('writing-chapter-ctx-rollback-latest'));
      expect(openChapterRollback).toHaveBeenCalledWith({
        projectPath: '/proj-1',
        chapterId: 'ch-2',
      });
    } finally {
      useSafeDeleteStore.setState(prev);
    }
  });

  it('WritingChapterSidebar blocks safe-delete/rollback/trash in 00000 sandbox showcase', () => {
    const openSafeDelete = vi.fn();
    const openChapterRollback = vi.fn();
    const openTrashDrawer = vi.fn();
    const toastSpy = vi.spyOn(useToastStore.getState(), 'showToast').mockImplementation(() => {});
    const prevSafeDelete = useSafeDeleteStore.getState();
    const prevApp = useAppStore.getState();
    useSafeDeleteStore.setState({ openSafeDelete, openChapterRollback, openTrashDrawer } as any);
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: 'Showcase',
        path: '/proj-00000',
        type: 'novel',
        isSandboxShowcase: true,
      },
      resolvedLocale: 'zh-CN',
      chainRunBySession: {},
      chainRunAnchorByProject: {},
    } as any);
    try {
      render(
        <WritingChapterSidebar
          projectPath="/proj-00000"
          novelChapters={CHAPTERS as any}
          chapterPositionMap={new Map()}
          writingChapterId="ch-1"
          chapterDerivationByChapter={{}}
          chapterStorySyncDrafts={{}}
          observedPaused={false}
          chaptersTitle="Chapters"
          chaptersHint="Hint"
          staleLabel="Stale"
          storySyncDraftLabel="Draft"
          sourcesLabel="Sources"
          batchSyncTooltip="Batch"
          formatUnnamedChapter={(id) => id}
          onOpenChapter={vi.fn()}
          onOpenStorySyncDraft={vi.fn()}
          onShowChapterSources={vi.fn()}
          onShowBatchSources={vi.fn()}
        />,
      );

      expect(screen.queryByTestId('writing-chapter-menu-btn-ch-1')).toBeNull();
      expect(screen.queryByTestId('writing-chapter-menu-btn-ch-2')).toBeNull();
      const row = document.querySelector('[data-writing-chapter-id="ch-2"]')!;
      fireEvent.contextMenu(row);
      expect(screen.queryByTestId('writing-chapter-ctx-safe-delete')).toBeNull();
      expect(screen.queryByTestId('writing-chapter-ctx-rollback-latest')).toBeNull();
      expect(screen.queryByTestId('writing-chapter-ctx-open-trash')).toBeNull();
      expect(toastSpy).toHaveBeenCalledTimes(1);
      expect(openSafeDelete).not.toHaveBeenCalled();
      expect(openChapterRollback).not.toHaveBeenCalled();
      expect(openTrashDrawer).not.toHaveBeenCalled();
    } finally {
      useSafeDeleteStore.setState(prevSafeDelete);
      useAppStore.setState({
        currentProject: prevApp.currentProject,
        chainRunBySession: prevApp.chainRunBySession,
        chainRunAnchorByProject: prevApp.chainRunAnchorByProject,
      } as any);
    }
  });

  it('WritingChapterSidebar disables safe-delete and rollback-latest while chapter chain is running', async () => {
    const openSafeDelete = vi.fn();
    const openChapterRollback = vi.fn();
    const prevSafeDelete = useSafeDeleteStore.getState();
    const prevApp = useAppStore.getState();
    useSafeDeleteStore.setState({ openSafeDelete, openChapterRollback } as any);
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'P', path: '/proj-1', type: 'novel' },
      resolvedLocale: 'zh-CN',
      chainRunBySession: {},
      chainRunAnchorByProject: {},
    } as any);
    try {
      render(
        <WritingChapterSidebar
          projectPath="/proj-1"
          novelChapters={CHAPTERS as any}
          chapterPositionMap={new Map()}
          writingChapterId="ch-2"
          chapterDerivationByChapter={{}}
          chapterStorySyncDrafts={{}}
          observedPaused={false}
          chainRunning
          chaptersTitle="Chapters"
          chaptersHint="Hint"
          staleLabel="Stale"
          storySyncDraftLabel="Draft"
          sourcesLabel="Sources"
          batchSyncTooltip="Batch"
          formatUnnamedChapter={(id) => id}
          onOpenChapter={vi.fn()}
          onOpenStorySyncDraft={vi.fn()}
          onShowChapterSources={vi.fn()}
          onShowBatchSources={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByTestId('writing-chapter-menu-btn-ch-2'));
      const deleteItem = await screen.findByTestId('writing-chapter-ctx-safe-delete');
      const rollbackItem = await screen.findByTestId('writing-chapter-ctx-rollback-latest');
      expect(deleteItem.getAttribute('aria-disabled')).toBe('true');
      expect(rollbackItem.getAttribute('aria-disabled')).toBe('true');
      expect(deleteItem.getAttribute('title')).toBeTruthy();
      expect(rollbackItem.getAttribute('title')).toBeTruthy();
      fireEvent.click(deleteItem);
      fireEvent.click(rollbackItem);
      expect(openSafeDelete).not.toHaveBeenCalled();
      expect(openChapterRollback).not.toHaveBeenCalled();

      // Also verify store-derived running chain (without explicit chainRunning prop)
      cleanup();
      rememberSessionProject('s-running', '/proj-1');
      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P', path: '/proj-1', type: 'novel' },
        resolvedLocale: 'zh-CN',
        chainRunBySession: { 's-running': makeRun('s-running', { status: 'running' }) },
        chainRunAnchorByProject: {},
      } as any);
      render(
        <WritingChapterSidebar
          projectPath="/proj-1"
          novelChapters={CHAPTERS as any}
          chapterPositionMap={new Map()}
          writingChapterId="ch-2"
          chapterDerivationByChapter={{}}
          chapterStorySyncDrafts={{}}
          observedPaused={false}
          chaptersTitle="Chapters"
          chaptersHint="Hint"
          staleLabel="Stale"
          storySyncDraftLabel="Draft"
          sourcesLabel="Sources"
          batchSyncTooltip="Batch"
          formatUnnamedChapter={(id) => id}
          onOpenChapter={vi.fn()}
          onOpenStorySyncDraft={vi.fn()}
          onShowChapterSources={vi.fn()}
          onShowBatchSources={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByTestId('writing-chapter-menu-btn-ch-2'));
      expect(
        (await screen.findByTestId('writing-chapter-ctx-safe-delete')).getAttribute(
          'aria-disabled',
        ),
      ).toBe('true');
      expect(
        (await screen.findByTestId('writing-chapter-ctx-rollback-latest')).getAttribute(
          'aria-disabled',
        ),
      ).toBe('true');
    } finally {
      useSafeDeleteStore.setState(prevSafeDelete);
      useAppStore.setState({
        currentProject: prevApp.currentProject,
        chainRunBySession: prevApp.chainRunBySession,
        chainRunAnchorByProject: prevApp.chainRunAnchorByProject,
      } as any);
    }
  });

  it('WritingChapterSidebar excludes interlude_bonus and side_story when computing latestChapterId', async () => {
    const openChapterRollback = vi.fn();
    const prevSafeDelete = useSafeDeleteStore.getState();
    const prevApp = useAppStore.getState();
    useSafeDeleteStore.setState({ openChapterRollback } as any);
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'P', path: '/proj-1', type: 'novel' },
      resolvedLocale: 'zh-CN',
      chainRunBySession: {},
      chainRunAnchorByProject: {},
    } as any);
    const chaptersWithExtras = [
      { id: 'ch-1', title: '第一章', sortOrder: 0, sections: [] },
      { id: 'ch-2', title: '第二章', sortOrder: 1, sections: [] },
      {
        id: 'ch-bonus',
        title: '番外一',
        sortOrder: 2,
        chapterKind: 'interlude_bonus',
        sections: [],
      },
      {
        id: 'ch-side',
        title: '外传一',
        sortOrder: 3,
        chapterKind: 'side_story',
        sections: [],
      },
    ];
    try {
      render(
        <WritingChapterSidebar
          projectPath="/proj-1"
          novelChapters={chaptersWithExtras as any}
          chapterPositionMap={new Map()}
          writingChapterId="ch-1"
          chapterDerivationByChapter={{}}
          chapterStorySyncDrafts={{}}
          observedPaused={false}
          chaptersTitle="Chapters"
          chaptersHint="Hint"
          staleLabel="Stale"
          storySyncDraftLabel="Draft"
          sourcesLabel="Sources"
          batchSyncTooltip="Batch"
          formatUnnamedChapter={(id) => id}
          onOpenChapter={vi.fn()}
          onOpenStorySyncDraft={vi.fn()}
          onShowChapterSources={vi.fn()}
          onShowBatchSources={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByTestId('writing-chapter-menu-btn-ch-bonus'));
      expect(await screen.findByTestId('writing-chapter-ctx-safe-delete')).toBeTruthy();
      expect(screen.queryByTestId('writing-chapter-ctx-rollback-latest')).toBeNull();

      fireEvent.click(screen.getByTestId('writing-chapter-menu-btn-ch-side'));
      expect(await screen.findByTestId('writing-chapter-ctx-safe-delete')).toBeTruthy();
      expect(screen.queryByTestId('writing-chapter-ctx-rollback-latest')).toBeNull();

      const latestMainlineRow = document.querySelector('[data-writing-chapter-id="ch-2"]')!;
      fireEvent.contextMenu(latestMainlineRow);
      fireEvent.click(await screen.findByTestId('writing-chapter-ctx-rollback-latest'));
      expect(openChapterRollback).toHaveBeenCalledWith({
        projectPath: '/proj-1',
        chapterId: 'ch-2',
      });
    } finally {
      useSafeDeleteStore.setState(prevSafeDelete);
      useAppStore.setState({
        currentProject: prevApp.currentProject,
        chainRunBySession: prevApp.chainRunBySession,
        chainRunAnchorByProject: prevApp.chainRunAnchorByProject,
      } as any);
    }
  });

  it('ChainOutcome renders reset broken checkpoint button for current-unavailable, terminal, and resumeError and omits expectedRunId', () => {
    const abortMock = vi.fn().mockResolvedValue(undefined);
    const prevReview = useChapterReviewStore.getState();
    useChapterReviewStore.setState({
      reviewAbort: abortMock,
      reviewResumeErrorBySession: {},
    } as any);
    try {
      const failedRun = makeRun('chain-reset', {
        runId: 'stale-run-1',
        resumable: false,
        errorMessage: 'native-chapter-checkpoint-current-unavailable',
      });
      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P', path: '/proj-1', type: 'novel' },
        resolvedLocale: 'zh-CN',
        chainRunBySession: { 'chain-reset': failedRun },
      } as any);
      render(
        <ChainOutcome
          sessionId="chain-reset"
          run={failedRun}
          timeline={{ sessionId: 'chain-reset', entries: [], runEnded: true, updatedAt: 1 }}
        />,
      );
      fireEvent.click(screen.getByTestId('writing-outcome-reset-checkpoint-btn'));
      expect(abortMock).toHaveBeenCalledWith('chain-reset', undefined, {
        omitExpectedRunId: true,
      });

      cleanup();
      abortMock.mockClear();

      // Resume attempt on a previously resumable run fails with native-chapter-checkpoint-terminal
      // surfaced via reviewResumeErrorBySession -> immediately flips to Reset broken checkpoint.
      const resumedRun = makeRun('chain-terminal-resume', {
        runId: 'stale-run-2',
        status: 'error',
        resumable: true,
        completedNodes: ['brief-compiler-node'],
        errorMessage: 'network timeout',
      });
      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P', path: '/proj-1', type: 'novel' },
        resolvedLocale: 'zh-CN',
        chainRunBySession: { 'chain-terminal-resume': resumedRun },
      } as any);
      useChapterReviewStore.setState({
        reviewAbort: abortMock,
        reviewResumeErrorBySession: {
          'chain-terminal-resume': {
            code: 'error',
            message: '链段续跑失败: native-chapter-checkpoint-terminal',
          },
        },
      } as any);
      render(
        <ChainOutcome
          sessionId="chain-terminal-resume"
          run={resumedRun}
          timeline={{
            sessionId: 'chain-terminal-resume',
            entries: [],
            runEnded: true,
            updatedAt: 2,
          }}
        />,
      );
      fireEvent.click(screen.getByTestId('writing-outcome-reset-checkpoint-btn'));
      expect(abortMock).toHaveBeenCalledWith('chain-terminal-resume', undefined, {
        omitExpectedRunId: true,
      });

      cleanup();
      abortMock.mockClear();

      // Aborted/interrupted run whose resume fails with native-chapter-checkpoint-terminal
      const abortedRun = makeRun('chain-aborted-terminal', {
        runId: 'stale-run-3',
        status: 'aborted',
        resumable: true,
        completedNodes: ['brief-compiler-node'],
      });
      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P', path: '/proj-1', type: 'novel' },
        resolvedLocale: 'zh-CN',
        chainRunBySession: { 'chain-aborted-terminal': abortedRun },
      } as any);
      useChapterReviewStore.setState({
        reviewAbort: abortMock,
        reviewResumeErrorBySession: {
          'chain-aborted-terminal': {
            code: 'error',
            message: '链段续跑失败: native-chapter-checkpoint-terminal',
          },
        },
      } as any);
      render(
        <ChainOutcome
          sessionId="chain-aborted-terminal"
          run={abortedRun}
          timeline={{
            sessionId: 'chain-aborted-terminal',
            entries: [],
            runEnded: true,
            updatedAt: 3,
          }}
        />,
      );
      fireEvent.click(screen.getByTestId('writing-outcome-reset-checkpoint-btn'));
      expect(abortMock).toHaveBeenCalledWith('chain-aborted-terminal', undefined, {
        omitExpectedRunId: true,
      });
    } finally {
      useChapterReviewStore.setState({
        reviewAbort: prevReview.reviewAbort,
        reviewResumeErrorBySession: prevReview.reviewResumeErrorBySession,
      } as any);
    }
  });

  it('reviewAbort omits stale expectedRunId only when omitExpectedRunId is set', async () => {
    const resumeSpy = vi.fn().mockResolvedValue({ status: 'aborted', errors: [] });
    const prevDesktop = (window as any).closureDesktop;
    const prevApp = useAppStore.getState();
    (window as any).closureDesktop = {
      ...(prevDesktop ?? {}),
      chapter: { ...(prevDesktop?.chapter ?? {}), resumeChapterChain: resumeSpy },
    };
    const staleRun = makeRun('chain-exp', { runId: 'stale-run-id', status: 'error' });
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'P', path: '/proj-1', type: 'novel' },
      resolvedLocale: 'zh-CN',
      chainRunBySession: { 'chain-exp': staleRun },
    } as any);
    try {
      await useChapterReviewStore.getState().reviewAbort('chain-exp');
      expect(resumeSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectPath: '/proj-1',
          sessionId: 'chain-exp',
          action: 'abort',
          expectedRunId: 'stale-run-id',
        }),
      );

      resumeSpy.mockClear();
      useAppStore.setState({ chainRunBySession: { 'chain-exp': staleRun } } as any);
      await useChapterReviewStore
        .getState()
        .reviewAbort('chain-exp', undefined, { omitExpectedRunId: true });
      expect(resumeSpy).toHaveBeenCalledTimes(1);
      expect(resumeSpy.mock.calls[0][0]).toMatchObject({
        projectPath: '/proj-1',
        sessionId: 'chain-exp',
        action: 'abort',
      });
      expect(resumeSpy.mock.calls[0][0].expectedRunId).toBeUndefined();
    } finally {
      (window as any).closureDesktop = prevDesktop;
      useAppStore.setState({
        currentProject: prevApp.currentProject,
        chainRunBySession: prevApp.chainRunBySession,
      } as any);
    }
  });

  it('ChainSessionBar disambiguates duplicate unnamed chains', () => {
    rememberSessionProject('s-a', '/proj-1');
    rememberSessionProject('s-b', '/proj-1');
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'P', path: '/proj-1', type: 'novel' },
      resolvedLocale: 'zh-CN',
      novelChapters: [],
      chainRunBySession: {
        's-a': makeRun('s-a', {
          status: 'paused',
          updatedAt: new Date(2026, 11, 28, 10, 5).getTime(),
        }),
        's-b': makeRun('s-b', {
          status: 'paused',
          updatedAt: new Date(2026, 11, 28, 14, 22).getTime(),
        }),
      },
    } as any);
    useChapterReviewStore.setState({ pausedReviewBySession: {} } as any);
    const { container } = render(<ChainSessionBar observedChainId="s-b" />);
    const labels = Array.from(container.querySelectorAll('.writing-chain-chip-label')).map(
      (el) => el.textContent,
    );
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
  });

  it('entryDurationMs freezes completed and paused nodes at completedAt instead of live now', () => {
    const base = { nodeId: 'draft-writer-agent', seq: 0, tools: [], reasoning: [], at: 1_000 };
    expect(entryDurationMs([{ ...base, status: 'done', completedAt: 88_000 }], 0, 466_000)).toBe(
      87_000,
    );
    expect(entryDurationMs([{ ...base, status: 'running', completedAt: 2_000 }], 0, 742_000)).toBe(
      1_000,
    );
    expect(entryDurationMs([{ ...base, status: 'running' }], 0, 121_000)).toBe(120_000);
  });

  it('sanitizeCraftGuideSummary replaces camelCase dev tokens with localized terms', () => {
    const labels: Record<string, string> = {
      'craft.hub.terms.voiceAnchorFields': '角色定位、口头禅与一句话锚点',
      'craft.hub.terms.npcAutonomy': '配角自主性',
      'craft.hub.terms.dramaticMisalignment': '戏剧错位',
      'craft.hub.terms.antiDeusExMachinaAndSanderson': '防机械降神法则',
      'craft.hub.terms.cadenceChapters': '推进节奏章数',
    };
    const out = sanitizeCraftGuideSummary(
      'roleTag/speechTic/oneLineAnchor · npcAutonomy · dramaticMisalignment · antiDeusExMachinaAndSanderson · cadenceChapters',
      (k) => labels[k] ?? k,
    );
    expect(out).not.toMatch(
      /roleTag|speechTic|oneLineAnchor|npcAutonomy|dramaticMisalignment|antiDeusExMachinaAndSanderson|cadenceChapters/,
    );
    expect(out).toContain('配角自主性');
  });

  it('formatChildHeaderRole sanitizes raw model IDs in council member headers', () => {
    const out = formatChildHeaderRole(
      '议会成员-gemini-4-neon-high-戏剧张力与节奏掌控',
      (id) => (id === 'gemini-4-neon-high' ? 'Neon High' : id),
      (k) => k,
    );
    expect(out).toBe('议会成员 · 戏剧张力与节奏掌控 · Neon High');
    expect(out).not.toContain('gemini-4-neon-high');
    const dotOut = formatChildHeaderRole(
      '议会成员·gemini-4-neon-high·逻辑自洽与时间线线索',
      (id) => (id === 'gemini-4-neon-high' ? 'Gemini Neon (High)' : id),
      (k) => k,
    );
    expect(dotOut).toBe('议会成员 · 逻辑自洽与时间线线索');
    expect(dotOut).not.toContain('gemini-4-neon-high');
  });
});
