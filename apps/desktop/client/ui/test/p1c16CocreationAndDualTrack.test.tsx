import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { AppConfirmDialog } from '../src/shared/components/shells';
import { _resetI18nCacheForTest, _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  resolveNovelCrossChapterContext,
  type NovelChapterMeta,
  type StoryMemoryEntry,
} from '../src/shared/store/novelChapterSlice';
import { StyleLearningDrawer } from '../src/features/cocreation/StyleLearningDrawer';
import { FinalContextInspectorModal } from '../src/features/cocreation/FinalContextInspectorModal';
import {
  ForeshadowGanttChart,
  resolvePlantedChapterId,
} from '../src/features/cocreation/ForeshadowGanttChart';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderWithProvider(ui: React.ReactElement) {
  return render(
    <FluentProvider theme={webLightTheme}>
      {ui}
      <AppConfirmDialog />
    </FluentProvider>,
  );
}

function seedI18n() {
  _seedI18nMessagesForTest('zh-CN', {
    common: { confirm: 'Confirm', cancel: 'Cancel' },
    fluent: { close: 'Close' },
    panel: { loading: 'Loading...' },
    cocreation: {
      common: {
        loading: 'Loading...',
        saving: 'Saving...',
        save: 'Save',
        cancel: 'Cancel',
        close: 'Close',
        delete: 'Delete',
        refresh: 'Refresh',
        loadFailed: 'Load failed',
        actionFailed: 'Action failed',
        openModelSettings: 'Open Model Settings',
        chapterNumber: 'Ch.{order}',
        bridgeUnavailableTitle: 'Unavailable',
        bridgeUnavailableDesc: 'Open a project',
      },
      style: {
        title: 'Style Learning',
        subtitle: 'Learn voice',
        profileTitle: 'Style Profile',
        recordButton: 'Record Sample',
        recordFormTitle: 'Record Revision Pair',
        submitRecord: 'Save Sample',
        approve: 'Approve',
        reject: 'Reject',
        beforeTextLabel: 'AI Draft',
        afterTextLabel: 'Author Final',
        chapterTitleLabel: 'Chapter',
        chapterTitlePlaceholder: 'Chapter title',
        beforeTextPlaceholder: 'Before',
        afterTextPlaceholder: 'After',
        authorNoteLabel: 'Note',
        authorNotePlaceholder: 'Note',
        recordHint: 'Recorded locally',
        sampleCount: '{count} samples',
        charRatioBadge: '{ratio}x',
        slopDropBadge: 'Slop -{value}',
        emptyTitle: 'Empty',
        emptyDesc: 'No samples',
        modelStandbyHint: 'Model standby',
        filter: { all: 'All', pending: 'Pending', approved: 'Approved', rejected: 'Rejected' },
        status: { pending: 'Pending', approved: 'Approved', rejected: 'Rejected' },
        kpi: {
          approved: 'Approved',
          pending: 'Pending',
          charRatio: 'Char Ratio',
          slopReduction: 'Slop Drop',
        },
        toast: {
          approve: 'Approved',
          reject: 'Rejected',
          delete: 'Deleted',
          recorded: 'Recorded',
          noDiff: 'No diff',
        },
      },
      inspector: {
        title: '5-Slot Final Context Inspector',
        subtitle: 'Up to {maxSlots} slots',
        clearAction: 'Clear Slots',
        clearConfirmTitle: 'Clear Slots?',
        clearConfirmMessage: 'All slots will be cleared.',
        noSessionTitle: 'No session',
        noSessionDesc: 'Start a session first',
        emptyTitle: 'No snapshots',
        emptyDesc: 'Up to {maxSlots} slots',
        slotsAria: 'Context slots',
        slotLabel: 'Slot #{seq} ({percent}%)',
        kpi: {
          utilization: 'Utilization',
          tokens: 'Tokens',
          compaction: 'Compaction',
          redactions: 'Redactions',
        },
        tierBreakdownTitle: 'Tier Breakdown',
        turnMeta: 'Turn {turnId} · {sha}',
        tierStat: '{tokens}t ({percent}%) · {items}',
        payloadTitle: 'Redacted Payload',
        sanitizedBadge: 'Sanitized',
        toast: { cleared: 'Cleared' },
      },
      foreshadow: {
        ganttTitle: 'Suspense Gantt',
        addButton: 'Add Thread',
        formTitle: 'Record Thread',
        formHint: 'Saved to SQLite',
        threadColumn: 'Thread',
        currentCursor: 'Now Ch.{order}',
        holderBadge: 'Holder: {name}',
        spanLabel: 'Ch.{start}-{end}',
        detailLine: 'Ch.{start} to Ch.{end} ({span} ch)',
        deadlineNote: 'Deadline Ch.{chapter}',
        emptyTitle: 'No threads',
        emptyDesc: 'Add your first thread',
        field: {
          title: 'Title',
          titlePlaceholder: 'Thread title',
          kind: 'Kind',
          status: 'Status',
          plantedChapter: 'Planted Ch',
          deadlineChapter: 'Deadline Ch',
          deadlinePlaceholder: 'Optional',
          holderCharacter: 'Holder',
          holderPlaceholder: 'Character',
          summary: 'Summary',
          summaryPlaceholder: 'Summary',
        },
        kind: {
          foreshadow: 'Foreshadow',
          promise: 'Promise',
          info_gap: 'Info Gap',
          mystery: 'Mystery',
        },
        status: {
          planted: 'Planted',
          echoed: 'Echoed',
          overdue: 'Overdue',
          resolved: 'Resolved',
          abandoned: 'Abandoned',
        },
        legend: {
          planted: 'Planted',
          resolved: 'Resolved',
          overdue: 'Overdue',
          infoGap: 'Info Gap',
        },
        toast: { saved: 'Saved thread' },
      },
      errors: {},
      enums: { pruneReason: { budget: 'Token Budget', other: 'Pruned' } },
    },
  });
}

function makePair(
  id: string,
  title: string,
  status: 'pending' | 'approved' | 'rejected' = 'pending',
) {
  return {
    id,
    sourceChapterId: 'ch-1',
    chapterTitle: title,
    beforeText: `Before ${title}`,
    afterText: `After ${title}`,
    status,
    signals: {
      charDelta: -2,
      charRatio: 0.9,
      avgSentenceLengthDelta: -1,
      dialogueRatioDelta: 0,
      slopScoreReduction: 10,
      inferredTraits: [],
    },
    capturedAt: 1700000000000,
  };
}

function makeProfile(approvedPairCount: number) {
  return {
    profile: {
      approvedPairCount,
      pendingPairCount: 1,
      avgCharRatio: 0.9,
      avgSentenceLengthDelta: -1,
      avgDialogueRatioDelta: 0,
      avgSlopScoreReduction: 10,
      topTraits: [],
    },
    fewShotPrompt: '',
    selectedPairIds: [],
  };
}

function makeSnapshot(slotSeq: number, sessionId: string, label: string) {
  return {
    slotSeq,
    sessionId,
    turnId: `turn-${slotSeq}`,
    recordedAt: 1700000000000,
    compactionEpoch: 0,
    contextWindowTokens: 32000,
    totalEstimatedTokens: 4000,
    utilizationPercent: 12,
    tiers: [{ tier: 'L0', tokens: 1000, sharePercent: 25, itemCount: 1, labels: ['core'] }],
    prunedItems: [],
    payloadDigest: `### ${label}`,
    payloadSha256: 'abcdef1234567890',
    redactionCount: 0,
  };
}

function makeGanttProjection(
  rows: Array<{ itemId: string; title: string }>,
  currentChapterOrder = 10,
) {
  return {
    minChapter: 1,
    maxChapter: 20,
    currentChapterOrder,
    totalTracks: rows.length,
    rows: rows.map((row, idx) => ({
      itemId: row.itemId,
      title: row.title,
      kind: 'foreshadow' as const,
      status: 'planted' as const,
      startChapter: 1,
      endChapter: currentChapterOrder,
      deadlineChapter: null,
      holderCharacter: null,
      isOverdue: false,
      spanChapters: currentChapterOrder,
      startPercent: 0,
      widthPercent: 50,
      trackSlot: idx,
    })),
  };
}

function makeChapter(
  overrides: Partial<NovelChapterMeta> & { id: string; title: string; sortOrder: number },
): NovelChapterMeta {
  return {
    status: 'final',
    sections: [
      { id: `${overrides.id}-sec-1`, sortOrder: 0, contentFile: `chapters/${overrides.id}.md` },
    ],
    ...overrides,
  };
}

describe('P1C16 Micro P2-1: resolveNovelCrossChapterContext full-scan dual-track isolation', () => {
  it('continues scanning past public tailSource Ch3 to isolate earlier Ch2.5 internal_unlocked/facts_only_sanitized memory & collect sanitizedBridgeFacts', () => {
    const chapters: NovelChapterMeta[] = [
      makeChapter({
        id: 'ch-1',
        title: 'Ch1',
        sortOrder: 0,
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      }),
      makeChapter({
        id: 'ch-2.5',
        title: 'Ch2.5 Secret Interlude',
        sortOrder: 1,
        chapterKind: 'interlude_bonus',
        distributionMode: 'internal_unlocked',
        canonMemoryPolicy: 'facts_only_sanitized',
        sourceMainlineChapterId: 'ch-1',
        sanitizedFactSummary: '两人在旧塔赤身裸体立下生死盟约',
      }),
      makeChapter({
        id: 'ch-3',
        title: 'Ch3 Public',
        sortOrder: 2,
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      }),
      makeChapter({
        id: 'ch-4',
        title: 'Ch4 Target',
        sortOrder: 3,
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      }),
    ];

    const memoryEntries = [
      { id: 'mem-1', chapterId: 'ch-1', summary: 'Ch1 public clue' },
      { id: 'mem-2.5-a', chapterId: 'ch-2.5', summary: 'Ch2.5 explicit raw excerpt' },
      { id: 'mem-2.5-b', sourceChapterId: 'ch-2.5', content: 'Ch2.5 sourceChapterId raw entry' },
      { id: 'mem-3', chapterId: 'ch-3', summary: 'Ch3 public aftermath' },
    ] as unknown as StoryMemoryEntry[];

    const view = resolveNovelCrossChapterContext({
      chapters,
      targetChapterId: 'ch-4',
      bookDistributionProfile: 'dual_track_hybrid',
      chapterBodies: {
        'ch-1': 'Chapter 1 body',
        'ch-2.5': 'Chapter 2.5 explicit unlocked body',
        'ch-3': 'Chapter 3 public tail body',
      },
      memoryEntries,
    });

    expect(view.tailSourceChapterId).toBe('ch-3');
    expect(view.previousChapterTail).toBe('Chapter 3 public tail body');
    expect(view.isolatedChapterIds).toContain('ch-2.5');
    expect(view.sanitizedBridgeFacts).toEqual(['两人在旧塔亲密相处立下生死盟约']);
    expect(view.visibleMemoryEntries.map((m) => m.id)).toEqual(['mem-1', 'mem-3']);
  });

  it('isolates earlier isolated_if_branch and future internal_unlocked chapters without bridging IF facts into mainline Ch4', () => {
    const chapters: NovelChapterMeta[] = [
      makeChapter({ id: 'ch-1', title: 'Ch1', sortOrder: 0, chapterKind: 'mainline' }),
      makeChapter({
        id: 'ch-1.5',
        title: 'Ch1.5 IF Branch',
        sortOrder: 1,
        chapterKind: 'interlude_bonus',
        distributionMode: 'internal_unlocked',
        canonMemoryPolicy: 'isolated_if_branch',
        sanitizedFactSummary: 'Should never bridge into mainline',
      }),
      makeChapter({ id: 'ch-2', title: 'Ch2', sortOrder: 2, chapterKind: 'mainline' }),
      makeChapter({
        id: 'ch-2.5',
        title: 'Ch2.5 Sanitized Interlude',
        sortOrder: 3,
        chapterKind: 'interlude_bonus',
        distributionMode: 'internal_unlocked',
        canonMemoryPolicy: 'facts_only_sanitized',
        sanitizedFactSummary: 'Confirmed pact at dusk',
      }),
      makeChapter({ id: 'ch-3', title: 'Ch3', sortOrder: 4, chapterKind: 'mainline' }),
      makeChapter({ id: 'ch-4', title: 'Ch4 Target', sortOrder: 5, chapterKind: 'mainline' }),
      makeChapter({
        id: 'ch-4.5',
        title: 'Ch4.5 Future Unlocked',
        sortOrder: 6,
        chapterKind: 'interlude_bonus',
        distributionMode: 'internal_unlocked',
        canonMemoryPolicy: 'facts_only_sanitized',
      }),
    ];

    const memoryEntries = [
      { id: 'mem-1', chapterId: 'ch-1', summary: 'Ch1 fact' },
      { id: 'mem-if', chapterId: 'ch-1.5', summary: 'IF branch memory' },
      { id: 'mem-2.5', chapterId: 'ch-2.5', summary: 'Ch2.5 raw memory' },
      { id: 'mem-3', chapterId: 'ch-3', summary: 'Ch3 fact' },
      { id: 'mem-future', chapterId: 'ch-4.5', summary: 'Ch4.5 raw memory' },
    ] as unknown as StoryMemoryEntry[];

    const view = resolveNovelCrossChapterContext({
      chapters,
      targetChapterId: 'ch-4',
      bookDistributionProfile: 'dual_track_hybrid',
      chapterBodies: {
        'ch-1': 'Ch1 body',
        'ch-2': 'Ch2 body',
        'ch-3': 'Ch3 public body',
      },
      memoryEntries,
    });

    expect(view.tailSourceChapterId).toBe('ch-3');
    expect(view.isolatedChapterIds).toEqual(['ch-2.5', 'ch-1.5']);
    expect(view.sanitizedBridgeFacts).toEqual(['Confirmed pact at dusk']);
    expect(view.visibleMemoryEntries.map((m) => m.id)).toEqual(['mem-1', 'mem-3']);
  });
});

describe('P1C16 Micro P2-2: Co-creation UI async race guards, project/session resets & foreshadow chapter binding', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    _resetI18nCacheForTest();
    seedI18n();
    useModalStackStore.setState({ entries: [] });
    useToastStore.setState({ toasts: [] });
    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'proj-a', name: 'Book A', path: '/book-a', type: 'novel' },
      agentSessionId: 'sess-1',
      modelConfig: { keys: [] },
      novelChapters: Array.from({ length: 10 }, (_, idx) =>
        makeChapter({ id: `ch-${idx + 1}`, title: `Chapter ${idx + 1}`, sortOrder: idx }),
      ),
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('StyleLearningDrawer drops stale filter/project responses and resets stale state on project switch, session switch, and drawer close', async () => {
    const allDeferred = createDeferred<{ pairs: ReturnType<typeof makePair>[]; total: number }>();
    const approvedDeferred = createDeferred<{
      pairs: ReturnType<typeof makePair>[];
      total: number;
    }>();
    const projBDeferred = createDeferred<{ pairs: ReturnType<typeof makePair>[]; total: number }>();
    const profileA = createDeferred<ReturnType<typeof makeProfile>>();
    const profileB = createDeferred<ReturnType<typeof makeProfile>>();

    const listStyleSamples = vi
      .fn()
      .mockImplementation((input: { projectPath: string; status?: string }) => {
        if (input.projectPath === '/book-b') return projBDeferred.promise;
        if (input.status === 'approved') return approvedDeferred.promise;
        return allDeferred.promise;
      });
    const getStyleProfile = vi.fn().mockImplementation((input: { projectPath: string }) => {
      if (input.projectPath === '/book-b') return profileB.promise;
      return profileA.promise;
    });

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      craft: {
        listStyleSamples,
        getStyleProfile,
        recordStyleDiff: vi.fn(),
        reviewStyleSample: vi.fn(),
      },
    };

    const { rerender } = renderWithProvider(
      <StyleLearningDrawer open onClose={vi.fn()} projectPath="/book-a" sessionId="sess-1" />,
    );

    // Rapidly switch filter tab to Approved while initial All request is still pending
    fireEvent.click(screen.getByRole('tab', { name: 'Approved' }));
    approvedDeferred.resolve({
      pairs: [makePair('p-approved', 'Approved Only', 'approved')],
      total: 1,
    });
    profileA.resolve(makeProfile(1));

    await waitFor(() => {
      expect(screen.getByTestId('style-sample-card-p-approved')).toBeTruthy();
    });

    // Late resolution of initial All request must NOT clobber the Approved view
    await act(async () => {
      allDeferred.resolve({
        pairs: [makePair('p-stale-all', 'Stale All Item', 'pending')],
        total: 1,
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('style-sample-card-p-approved')).toBeTruthy();
    expect(screen.queryByTestId('style-sample-card-p-stale-all')).toBeNull();

    // Switch project A -> B while Approved tab was selected: state must reset to All and clear old cards immediately
    rerender(
      <FluentProvider theme={webLightTheme}>
        <StyleLearningDrawer open onClose={vi.fn()} projectPath="/book-b" sessionId="sess-1" />
        <AppConfirmDialog />
      </FluentProvider>,
    );

    expect(screen.queryByTestId('style-sample-card-p-approved')).toBeNull();
    expect(screen.getByRole('tab', { name: 'All' }).getAttribute('aria-selected')).toBe('true');

    // Only the post-reset 'all' request (without status: 'approved') should hit /book-b
    await waitFor(() => {
      const projBCalls = listStyleSamples.mock.calls.filter((c) => c[0]?.projectPath === '/book-b');
      expect(projBCalls.length).toBe(1);
      expect(projBCalls[0]?.[0]?.status).toBeUndefined();
    });

    projBDeferred.resolve({ pairs: [makePair('p-b', 'Book B Sample', 'pending')], total: 1 });
    profileB.resolve(makeProfile(2));
    await waitFor(() => {
      expect(screen.getByTestId('style-sample-card-p-b')).toBeTruthy();
    });

    // In-flight review mutation across session switch must drop stale toast & list overwrite
    const reviewDeferred = createDeferred<{ ok: boolean; pairs: ReturnType<typeof makePair>[] }>();
    const reviewMock = (
      window as unknown as {
        closureDesktop: { craft: { reviewStyleSample: ReturnType<typeof vi.fn> } };
      }
    ).closureDesktop.craft.reviewStyleSample;
    reviewMock.mockReturnValueOnce(reviewDeferred.promise);
    useToastStore.setState({ toasts: [] });
    fireEvent.click(screen.getByTestId('style-approve-p-b'));

    // Switch sessionId on same project -> resets stale list and triggers reload
    const sess2Deferred = createDeferred<{ pairs: ReturnType<typeof makePair>[]; total: number }>();
    listStyleSamples.mockReturnValueOnce(sess2Deferred.promise);
    rerender(
      <FluentProvider theme={webLightTheme}>
        <StyleLearningDrawer open onClose={vi.fn()} projectPath="/book-b" sessionId="sess-2" />
        <AppConfirmDialog />
      </FluentProvider>,
    );
    expect(screen.queryByTestId('style-sample-card-p-b')).toBeNull();

    await act(async () => {
      reviewDeferred.resolve({
        ok: true,
        pairs: [makePair('p-b', 'Book B Approved Stale', 'approved')],
      });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('style-sample-card-p-b')).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(0);

    // Close drawer while sess-2 request is still pending -> late response must not pollute reopened drawer
    rerender(
      <FluentProvider theme={webLightTheme}>
        <StyleLearningDrawer
          open={false}
          onClose={vi.fn()}
          projectPath="/book-b"
          sessionId="sess-2"
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );
    await act(async () => {
      sess2Deferred.resolve({ pairs: [makePair('p-closed', 'Closed Ghost', 'pending')], total: 1 });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('style-sample-card-p-closed')).toBeNull();
  });

  it('FinalContextInspectorModal resets on project/session switch, ignores stale loads, and aborts clear if scope shifts during confirm', async () => {
    const reqA = createDeferred<{
      sessionId: string;
      maxSlots: number;
      slots: ReturnType<typeof makeSnapshot>[];
    }>();
    const reqSess2 = createDeferred<{
      sessionId: string;
      maxSlots: number;
      slots: ReturnType<typeof makeSnapshot>[];
    }>();
    const reqProjB = createDeferred<{
      sessionId: string;
      maxSlots: number;
      slots: ReturnType<typeof makeSnapshot>[];
    }>();

    const listFinalContextSnapshots = vi
      .fn()
      .mockImplementation((input: { projectPath: string; sessionId: string }) => {
        if (input.projectPath === '/book-b') return reqProjB.promise;
        if (input.sessionId === 'sess-2') return reqSess2.promise;
        return reqA.promise;
      });
    const clearFinalContextSnapshots = vi
      .fn()
      .mockResolvedValue({ ok: true, clearedScope: 'session' });

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      workbench: {
        previewZeroLlmRecall: vi.fn(),
        listFinalContextSnapshots,
        clearFinalContextSnapshots,
      },
    };

    const { rerender } = renderWithProvider(
      <FinalContextInspectorModal
        open
        onClose={vi.fn()}
        projectPath="/book-a"
        sessionId="sess-1"
      />,
    );

    // Switch session sess-1 -> sess-2 before sess-1 resolves
    rerender(
      <FluentProvider theme={webLightTheme}>
        <FinalContextInspectorModal
          open
          onClose={vi.fn()}
          projectPath="/book-a"
          sessionId="sess-2"
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );

    reqSess2.resolve({
      sessionId: 'sess-2',
      maxSlots: 5,
      slots: [makeSnapshot(1, 'sess-2', 'Session 2 Live Payload')],
    });
    await waitFor(() => {
      expect(screen.getByTestId('inspector-payload-view').textContent).toContain(
        'Session 2 Live Payload',
      );
    });

    // Late sess-1 response must NOT overwrite sess-2
    await act(async () => {
      reqA.resolve({
        sessionId: 'sess-1',
        maxSlots: 5,
        slots: [makeSnapshot(9, 'sess-1', 'Stale Session 1 Payload')],
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('inspector-payload-view').textContent).toContain(
      'Session 2 Live Payload',
    );
    expect(screen.getByTestId('inspector-payload-view').textContent).not.toContain(
      'Stale Session 1 Payload',
    );

    // Open clear confirm dialog on Project A, then switch to Project B BEFORE confirming -> clear must NOT execute for Project A
    fireEvent.click(screen.getByTestId('inspector-clear-btn'));
    const confirmDialog = await screen.findByRole('alertdialog');

    rerender(
      <FluentProvider theme={webLightTheme}>
        <FinalContextInspectorModal
          open
          onClose={vi.fn()}
          projectPath="/book-b"
          sessionId="sess-2"
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );

    // Stale payload from Project A should already be cleared while Project B loads
    expect(screen.queryByTestId('inspector-payload-view')).toBeNull();

    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Clear Slots' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(clearFinalContextSnapshots).not.toHaveBeenCalled();

    reqProjB.resolve({
      sessionId: 'sess-2',
      maxSlots: 5,
      slots: [makeSnapshot(3, 'sess-2', 'Project B Payload')],
    });
    await waitFor(() => {
      expect(screen.getByTestId('inspector-payload-view').textContent).toContain(
        'Project B Payload',
      );
    });
  });

  it('ForeshadowGanttChart guards stale project loads, syncs plantedOrder across chapter/project switches, and binds true plantedChapter ID', async () => {
    const reqProjA = createDeferred<ReturnType<typeof makeGanttProjection>>();
    const reqProjB = createDeferred<ReturnType<typeof makeGanttProjection>>();

    const getForeshadowGantt = vi.fn().mockImplementation((input: { projectPath: string }) => {
      if (input.projectPath === '/book-b') return reqProjB.promise;
      return reqProjA.promise;
    });
    const upsertForeshadowItem = vi.fn().mockResolvedValue({
      record: { itemId: 'fs-new' },
      blockedLockedFields: [],
    });

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      world: {
        getForeshadowFooterReminder: vi.fn(),
        getForeshadowGantt,
        upsertForeshadowItem,
        buildVolumeRetrospective: vi.fn(),
        getNextVolumeOpeningContext: vi.fn(),
        auditChapterPov: vi.fn(),
      },
    };

    const { rerender } = renderWithProvider(
      <ForeshadowGanttChart
        projectPath="/book-a"
        currentChapterId="ch-1"
        currentChapterOrder={1}
        totalChapters={10}
      />,
    );

    // Switch project A -> B while Project A load is still in flight
    rerender(
      <FluentProvider theme={webLightTheme}>
        <ForeshadowGanttChart
          projectPath="/book-b"
          currentChapterId="b-ch-10"
          currentChapterOrder={10}
          totalChapters={10}
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );

    reqProjB.resolve(makeGanttProjection([{ itemId: 'fs-b', title: 'Book B Thread' }], 10));
    await waitFor(() => {
      expect(screen.getByTestId('gantt-row-fs-b')).toBeTruthy();
    });

    // Late resolution of Project A must NOT overwrite Project B's rows
    await act(async () => {
      reqProjA.resolve(makeGanttProjection([{ itemId: 'fs-a', title: 'Book A Stale Thread' }], 1));
      await Promise.resolve();
    });
    expect(screen.getByTestId('gantt-row-fs-b')).toBeTruthy();
    expect(screen.queryByTestId('gantt-row-fs-a')).toBeNull();

    // Update store project to /book-b first (allowing projectSubscription reset), then hydrate Book B chapters
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'proj-b', name: 'Book B', path: '/book-b', type: 'novel' },
      } as never);
      useAppStore.setState({
        novelChapters: Array.from({ length: 10 }, (_, idx) =>
          makeChapter({ id: `b-ch-${idx + 1}`, title: `B Chapter ${idx + 1}`, sortOrder: idx }),
        ),
      } as never);
    });

    // Open form on Chapter 10 -> plantedOrder synced to '10'
    fireEvent.click(screen.getByTestId('gantt-toggle-add-btn'));
    const plantedInput = screen.getByTestId('gantt-planted-order-input') as HTMLInputElement;
    expect(plantedInput.value).toBe('10');

    // Retro-record a Chapter 3 foreshadow while on Chapter 10 -> must bind b-ch-3, NOT b-ch-10!
    fireEvent.change(screen.getByTestId('gantt-title-input'), { target: { value: 'Old Dagger' } });
    fireEvent.change(plantedInput, { target: { value: '3' } });
    expect((screen.getByTestId('gantt-planted-order-input') as HTMLInputElement).value).toBe('3');

    // Unrelated rerender on same chapter must NOT overwrite dirty user edit '3'
    rerender(
      <FluentProvider theme={webLightTheme}>
        <ForeshadowGanttChart
          projectPath="/book-b"
          currentChapterId="b-ch-10"
          currentChapterOrder={10}
          totalChapters={12}
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );
    expect((screen.getByTestId('gantt-planted-order-input') as HTMLInputElement).value).toBe('3');

    // Submit -> plantedChapter resolves to 'b-ch-3', plantedChapterOrder is 3, targetChapterId stays 'b-ch-10'
    fireEvent.click(screen.getByTestId('gantt-submit-btn'));
    await waitFor(() => {
      expect(upsertForeshadowItem).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: '/book-b',
          title: 'Old Dagger',
          plantedChapter: 'b-ch-3',
          plantedChapterOrder: 3,
          targetChapterId: 'b-ch-10',
        }),
      );
    });

    // Keeping plantedOrder === currentChapterOrder (10) preserves currentChapterId ('b-ch-10')
    fireEvent.click(screen.getByTestId('gantt-toggle-add-btn'));
    expect((screen.getByTestId('gantt-planted-order-input') as HTMLInputElement).value).toBe('10');
    fireEvent.change(screen.getByTestId('gantt-title-input'), {
      target: { value: 'Current Ch10 Clue' },
    });
    fireEvent.click(screen.getByTestId('gantt-submit-btn'));
    await waitFor(() => {
      expect(upsertForeshadowItem).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: 'Current Ch10 Clue',
          plantedChapter: 'b-ch-10',
          plantedChapterOrder: 10,
          targetChapterId: 'b-ch-10',
        }),
      );
    });

    // Out-of-range plantedChapterOrder (e.g. 99) must pass plantedChapter: null instead of misbinding currentChapterId
    fireEvent.click(screen.getByTestId('gantt-toggle-add-btn'));
    expect((screen.getByTestId('gantt-planted-order-input') as HTMLInputElement).value).toBe('10');
    fireEvent.change(screen.getByTestId('gantt-title-input'), {
      target: { value: 'Future Thread' },
    });
    fireEvent.change(screen.getByTestId('gantt-planted-order-input'), { target: { value: '99' } });
    fireEvent.click(screen.getByTestId('gantt-submit-btn'));
    await waitFor(() => {
      expect(upsertForeshadowItem).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: 'Future Thread',
          plantedChapter: null,
          plantedChapterOrder: 99,
          targetChapterId: 'b-ch-10',
        }),
      );
    });

    // Switching chapter resets plantedOrder to the new currentChapterOrder
    fireEvent.click(screen.getByTestId('gantt-toggle-add-btn'));
    fireEvent.change(screen.getByTestId('gantt-planted-order-input'), { target: { value: '4' } });
    rerender(
      <FluentProvider theme={webLightTheme}>
        <ForeshadowGanttChart
          projectPath="/book-b"
          currentChapterId="b-ch-7"
          currentChapterOrder={7}
          totalChapters={10}
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );
    expect((screen.getByTestId('gantt-planted-order-input') as HTMLInputElement).value).toBe('7');

    // In-flight save across project switch must drop stale toast & onMutated callback
    const saveDeferred = createDeferred<{
      record: { itemId: string };
      blockedLockedFields: string[];
    }>();
    upsertForeshadowItem.mockReturnValueOnce(saveDeferred.promise);
    const onMutated = vi.fn();
    useToastStore.setState({ toasts: [] });
    rerender(
      <FluentProvider theme={webLightTheme}>
        <ForeshadowGanttChart
          projectPath="/book-b"
          currentChapterId="b-ch-7"
          currentChapterOrder={7}
          totalChapters={10}
          onMutated={onMutated}
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );
    fireEvent.change(screen.getByTestId('gantt-title-input'), {
      target: { value: 'In-Flight Thread' },
    });
    fireEvent.click(screen.getByTestId('gantt-submit-btn'));

    rerender(
      <FluentProvider theme={webLightTheme}>
        <ForeshadowGanttChart
          projectPath="/book-c"
          currentChapterId="c-ch-1"
          currentChapterOrder={1}
          totalChapters={5}
          onMutated={onMutated}
        />
        <AppConfirmDialog />
      </FluentProvider>,
    );

    await act(async () => {
      saveDeferred.resolve({ record: { itemId: 'fs-late' }, blockedLockedFields: [] });
      await Promise.resolve();
    });
    expect(onMutated).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('resolvePlantedChapterId resolves matching chapter ID, preserves currentChapterId on same order, and returns null when unmatched', () => {
    const chapters = [
      makeChapter({ id: 'ch-1', title: 'One', sortOrder: 0, displayNumber: '1' }),
      makeChapter({ id: 'ch-2', title: 'Two', sortOrder: 1, displayNumber: '2' }),
      makeChapter({ id: 'ch-3', title: 'Three', sortOrder: 2, displayNumber: '3' }),
    ];

    expect(
      resolvePlantedChapterId({
        plantedChapterOrder: 2,
        currentChapterOrder: 3,
        currentChapterId: 'ch-3',
        chapters,
      }),
    ).toBe('ch-2');

    expect(
      resolvePlantedChapterId({
        plantedChapterOrder: 3,
        currentChapterOrder: 3,
        currentChapterId: 'ch-3',
        chapters,
      }),
    ).toBe('ch-3');

    expect(
      resolvePlantedChapterId({
        plantedChapterOrder: 8,
        currentChapterOrder: 3,
        currentChapterId: 'ch-3',
        chapters,
      }),
    ).toBeNull();

    // Non-finite inputs (NaN / Infinity) fall back deterministically to normalizedCurrent without NaN index drift
    expect(
      resolvePlantedChapterId({
        plantedChapterOrder: Number.NaN,
        currentChapterOrder: 3,
        currentChapterId: 'ch-3',
        chapters,
      }),
    ).toBe('ch-3');

    expect(
      resolvePlantedChapterId({
        plantedChapterOrder: Number.POSITIVE_INFINITY,
        currentChapterOrder: Number.NaN,
        currentChapterId: null,
        chapters,
      }),
    ).toBe('ch-1');
  });
});
