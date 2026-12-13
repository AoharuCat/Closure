// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeepInquiryStreamEvent,
  DeepReadingDetailResult,
  DeepReadingSessionSummary,
} from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import {
  ensureDeepInquiryEventSubscription,
  sisterStreamKey,
} from '../src/shared/store/deepInquirySlice';
import {
  readPersistedOpenTabs,
  readPersistedStreamingByCard,
  summarizeDeepCreativeBadgeMetrics,
} from '../src/shared/store/deepInquiryMultiOpenHelpers';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { DeepCreativeRunTabs } from '../src/features/deep-creative/v2/DeepCreativeRunTabs';
import { DeepInquiryWorkbench } from '../src/features/deep-creative/v2/DeepInquiryWorkbench';
import { DeepReadWorkspace } from '../src/features/deep-creative/v2/DeepReadWorkspace';
import { DeepInquiryFocusStrip } from '../src/features/agent-panel/DeepInquiryFocusStrip';
import {
  consumeDeepCreativeHandoff,
  dispatchDeepCreativeHandoff,
} from '../src/features/deep-creative/v2/deepCreativeHandoff';
import { selectHasActiveTrayWork } from '../src/shared/components/CloseBehaviorDialog';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PROJECT_PATH = '/proj/wave3b';

function makeRun(
  runId: string,
  overrides: Partial<DeepInquiryRunSummary> = {},
): DeepInquiryRunSummary {
  return {
    runId,
    projectPath: PROJECT_PATH,
    slug: `slug-${runId}`,
    mode: 'research',
    title: `Run ${runId}`,
    rootQuestion: `Question ${runId}`,
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'running',
    currentPhase: 'cards',
    dualLoopRound: 1,
    activeSistersCount: 1,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 500,
    unlimitedCeiling: false,
    softCeilingTokens: 50_000,
    leaseHealth: 'healthy',
    artifactDirRelPath: `research/${runId}`,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_001_000,
    ...overrides,
  };
}

function makeDetail(
  runId: string,
  overrides: Partial<DeepInquiryDetailResult> = {},
): DeepInquiryDetailResult {
  return {
    ok: true,
    run: makeRun(runId, { title: `Detail ${runId}` }),
    nodes: [],
    edges: [],
    cards: [],
    contradictions: [],
    divergenceOptions: [],
    consultations: [],
    steerReceipts: [],
    sources: [],
    narrativeReportMarkdown: `Report ${runId}`,
    ...overrides,
  };
}

function makeReadingSession(
  sessionId: string,
  overrides: Partial<DeepReadingSessionSummary> = {},
): DeepReadingSessionSummary {
  return {
    sessionId,
    projectPath: PROJECT_PATH,
    slug: `read-${sessionId}`,
    title: `Read ${sessionId}`,
    docIds: ['doc-1'],
    status: 'active',
    turnCount: 1,
    artifactDirRelPath: `reading/${sessionId}`,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_001_000,
    ...overrides,
  };
}

function makeReadingDetail(
  sessionId: string,
  overrides: Partial<DeepReadingDetailResult> = {},
): DeepReadingDetailResult {
  return {
    ok: true,
    session: makeReadingSession(sessionId),
    outline: [],
    currentPageText: `Page of ${sessionId}`,
    currentPhysicalPage: 1,
    turns: [],
    ...overrides,
  };
}

describe('Wave 3B: Deep Creation True Multi-Open UI & Store (U1-U8)', () => {
  let emitStreamEvent: ((ev: DeepInquiryStreamEvent) => void) | null = null;
  let mockBridge: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    runProjectResets();
    emitStreamEvent = null;
    mockBridge = {
      listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
      getRunDetail: vi.fn().mockImplementation(async ({ runId }: { runId: string }) => {
        const existing = useAppStore.getState().diRuns.find((r) => r.runId === runId);
        return makeDetail(runId, existing ? { run: existing } : {});
      }),
      createRun: vi.fn().mockResolvedValue({ ok: true }),
      controlRun: vi.fn().mockResolvedValue({ ok: true }),
      sendSteerMessage: vi.fn().mockResolvedValue({ ok: true }),
      markSeen: vi.fn().mockResolvedValue({ ok: true }),
      submitDecision: vi.fn().mockResolvedValue({ ok: true }),
      consultCard: vi.fn().mockResolvedValue({ ok: true }),
      promoteConsultation: vi.fn().mockResolvedValue(makeDetail('run-1')),
      stageApplyPlan: vi.fn().mockResolvedValue({ ok: true, stagedCount: 1 }),
      listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
      startReading: vi.fn().mockResolvedValue(makeReadingDetail('read-new')),
      getReadingDetail: vi.fn().mockImplementation(async ({ sessionId }: { sessionId: string }) => {
        const existing = useAppStore
          .getState()
          .diReadingSessions.find((s) => s.sessionId === sessionId);
        return makeReadingDetail(sessionId, existing ? { session: existing } : {});
      }),
      runReadingAction: vi.fn().mockResolvedValue(makeReadingDetail('read-1')),
      deleteDeepReadingSession: vi.fn().mockResolvedValue({
        ok: true,
        deleted: true,
        sessionId: 'read-1',
        removedDbRows: 2,
        removedArtifactPaths: [],
      }),
      promoteNoteToInquiry: vi.fn().mockResolvedValue({ ok: true }),
      dispatchCardBoard: vi
        .fn()
        .mockResolvedValue({ ok: true, runId: 'r1', title: 'B', status: 'running', cards: [] }),
      onEvent: vi.fn().mockImplementation((cb: (ev: DeepInquiryStreamEvent) => void) => {
        emitStreamEvent = cb;
        return () => {
          emitStreamEvent = null;
        };
      }),
    };
    vi.stubGlobal('closureDesktop', { deepInquiry: mockBridge });
    useAppStore.setState({
      currentProject: {
        path: PROJECT_PATH,
        name: 'Wave 3B',
        projectId: 'proj-wave3b',
      } as never,
      resolvedLocale: 'zh-CN',
      materialsList: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('U1: renders multi-open run & reading tabs, shadow slot indicator, persists open tabs, and closes tab cleanly', async () => {
    const runA = makeRun('run-a', {
      title: '伏笔推演 A',
      status: 'running',
      branchMetadata: {
        workspaceMode: 'branch_workspace',
        mergeStatus: 'active',
        commitCount: 1,
        journalOpCount: 0,
      },
    });
    const runB = makeRun('run-b', {
      title: '冲突裁决 B',
      status: 'awaiting-author',
      pendingAuthorDecisionCount: 1,
      branchMetadata: {
        workspaceMode: 'branch_workspace',
        mergeStatus: 'ready_clean',
        commitCount: 2,
        journalOpCount: 0,
      },
    });
    const readA = makeReadingSession('read-a', { title: '原典精读 A', status: 'running' });

    useAppStore.setState({
      diRuns: [runA, runB],
      diReadingSessions: [readA],
    });
    await useAppStore.getState().diOpenRun('run-a');
    await useAppStore.getState().diOpenRun('run-b');
    await useAppStore.getState().diOpenReadingSession('read-a');

    expect(readPersistedOpenTabs(PROJECT_PATH)).toEqual({
      runIds: ['run-a', 'run-b'],
      readingIds: ['read-a'],
    });

    render(<DeepCreativeRunTabs />);
    expect(screen.getByTestId('di-open-tabs-bar')).toBeTruthy();
    expect(screen.getByTestId('di-open-tab-run-run-a').getAttribute('data-status')).toBe('running');
    expect(screen.getByTestId('di-open-tab-run-run-b').getAttribute('data-status')).toBe('warning');
    expect(screen.getByTestId('di-open-tab-reading-read-a').getAttribute('data-status')).toBe(
      'running',
    );
    expect(screen.getByTestId('di-shadow-slots-badge').textContent).toContain('2/3');

    // Close active reading tab -> falls back to open run tab without deleting session
    fireEvent.click(screen.getByTestId('di-open-tab-close-reading-read-a'));
    await waitFor(() => {
      expect(useAppStore.getState().diOpenReadingIds).toEqual([]);
      expect(useAppStore.getState().diCurrentRunId).toBe('run-b');
    });
    expect(useAppStore.getState().diReadingSessions).toHaveLength(1);
  });

  it('U2 & U5: isolates keyed detail caches and per-run errors with zero stale cross-run flash', async () => {
    const runADetail = makeDetail('run-a', { narrativeReportMarkdown: 'Report A' });
    const runBDef = deferred<DeepInquiryDetailResult>();
    mockBridge.getRunDetail.mockResolvedValueOnce(runADetail).mockReturnValueOnce(runBDef.promise);

    await useAppStore.getState().diOpenRun('run-a');
    expect(useAppStore.getState().diCurrentDetail?.narrativeReportMarkdown).toBe('Report A');

    // Start opening cold Run B -> must immediately clear stale Run A detail (no flash!)
    const openB = useAppStore.getState().diOpenRun('run-b');
    expect(useAppStore.getState().diCurrentRunId).toBe('run-b');
    expect(useAppStore.getState().diCurrentDetail).toBeNull();
    expect(useAppStore.getState().diDetailByRunId['run-a']?.narrativeReportMarkdown).toBe(
      'Report A',
    );

    // Run B fails -> error recorded ONLY on run-b; switching back to run-a restores cached detail & null error
    runBDef.resolve({
      ok: false,
      error: 'run-b failed',
      nodes: [],
      edges: [],
      cards: [],
      contradictions: [],
      divergenceOptions: [],
      consultations: [],
      steerReceipts: [],
      sources: [],
    });
    await openB;
    expect(useAppStore.getState().diDetailErrorByRunId['run-b']).toBe('run-b failed');
    expect(useAppStore.getState().diCurrentDetail).toBeNull();

    // Switching back to run-a immediately displays cached run-a without run-b's error
    const reOpenA = deferred<DeepInquiryDetailResult>();
    mockBridge.getRunDetail.mockReturnValueOnce(reOpenA.promise);
    const pA = useAppStore.getState().diOpenRun('run-a');
    expect(useAppStore.getState().diCurrentDetail?.narrativeReportMarkdown).toBe('Report A');
    expect(useAppStore.getState().diDetailError).toBeNull();
    reOpenA.resolve(runADetail);
    await pA;

    // Reading sessions also avoid stale detail flash
    const readADetail = makeReadingDetail('read-a');
    const readBDef = deferred<DeepReadingDetailResult>();
    mockBridge.getReadingDetail
      .mockResolvedValueOnce(readADetail)
      .mockReturnValueOnce(readBDef.promise);
    await useAppStore.getState().diOpenReadingSession('read-a');
    expect(useAppStore.getState().diCurrentReadingDetail?.currentPageText).toBe('Page of read-a');
    const openReadB = useAppStore.getState().diOpenReadingSession('read-b');
    expect(useAppStore.getState().diCurrentReadingDetail).toBeNull();
    readBDef.resolve(makeReadingDetail('read-b'));
    await openReadB;
    expect(useAppStore.getState().diReadingDetailBySessionId['read-a']?.currentPageText).toBe(
      'Page of read-a',
    );
    expect(useAppStore.getState().diReadingDetailBySessionId['read-b']?.currentPageText).toBe(
      'Page of read-b',
    );
  });

  it('U3: isolates per-session reading busy state, keeps start non-blocking, and wires delete confirmation UI', async () => {
    const actionADef = deferred<DeepReadingDetailResult>();
    mockBridge.runReadingAction.mockReturnValueOnce(actionADef.promise);
    const startDef = deferred<DeepReadingDetailResult>();
    mockBridge.startReading.mockReturnValueOnce(startDef.promise);

    useAppStore.setState({
      diReadingSessions: [makeReadingSession('read-a'), makeReadingSession('read-b')],
      diReadingDetailBySessionId: {
        'read-a': makeReadingDetail('read-a'),
        'read-b': makeReadingDetail('read-b'),
      },
      diCurrentReadingId: 'read-a',
      diCurrentReadingDetail: makeReadingDetail('read-a'),
    });

    // Action running on Session A locks Session A ONLY, NOT Session B
    const pActA = useAppStore
      .getState()
      .diRunReadingAction({ sessionId: 'read-a', actionKind: 'overview' });
    expect(useAppStore.getState().diReadingActionBusyBySessionId['read-a']).toBe(true);
    expect(useAppStore.getState().diReadingActionBusy).toBe(true);

    await useAppStore.getState().diOpenReadingSession('read-b');
    expect(useAppStore.getState().diReadingActionBusy).toBe(false);
    expect(useAppStore.getState().diReadingActionBusyBySessionId['read-a']).toBe(true);
    actionADef.resolve(makeReadingDetail('read-a'));
    await pActA;
    expect(useAppStore.getState().diReadingActionBusyBySessionId['read-a']).toBeUndefined();

    // Return to reading home -> test non-blocking start & delete UI
    mockBridge.listReadingSessions.mockResolvedValue({
      ok: true,
      sessions: [makeReadingSession('read-a'), makeReadingSession('read-b')],
    });
    useAppStore.getState().diCloseReadingSession();
    const confirmSpy = vi.fn().mockResolvedValue(true);
    useConfirmStore.setState({ requestConfirm: confirmSpy as never });

    render(<DeepReadWorkspace />);
    fireEvent.change(screen.getByTestId('di-read-custom-doc-input'), {
      target: { value: 'doc-99' },
    });
    fireEvent.click(screen.getByTestId('di-start-reading-btn'));
    await waitFor(() => {
      expect(useAppStore.getState().diReadingStartingCount).toBe(1);
    });
    // Non-blocking: start button remains clickable for launching a second reading session
    expect((screen.getByTestId('di-start-reading-btn') as HTMLButtonElement).disabled).toBe(false);
    startDef.resolve(makeReadingDetail('read-new'));

    fireEvent.click(screen.getByTestId('di-delete-reading-read-a'));
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(mockBridge.deleteDeepReadingSession).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        sessionId: 'read-a',
      });
    });
  });

  it('U4 & U5: excludes archived runs from badge counts and renders FocusStrip +N switcher with per-run awaiting focus', async () => {
    const archivedAwaiting = makeRun('run-arch', {
      status: 'awaiting-author',
      pendingAuthorDecisionCount: 4,
      archivedAtMs: 1_700_000_002_000,
    });
    const runA = makeRun('run-a', {
      title: '推演 Alpha',
      status: 'awaiting-author',
      pendingAuthorDecisionCount: 1,
    });
    const runB = makeRun('run-b', { title: '推演 Beta', status: 'running', activeSistersCount: 2 });
    const readRunning = makeReadingSession('read-r', { status: 'running' });

    const metrics = summarizeDeepCreativeBadgeMetrics(
      [archivedAwaiting, runA, runB],
      [readRunning],
    );
    expect(metrics.awaitingCount).toBe(1);
    expect(metrics.pendingMessages).toBe(1);
    expect(metrics.runningCount).toBe(1);
    expect(metrics.activeReadingCount).toBe(1);
    expect(metrics.totalBadgeCount).toBe(3);

    useAppStore.setState({
      diRuns: [archivedAwaiting, runA, runB],
      diAwaitingFocusByRunId: {
        'run-a': {
          runId: 'run-a',
          runTitle: '推演 Alpha',
          nodeId: 'node-a',
          nodeTitle: '分支 A',
          realDepth: 2,
          prompt: { summary: '请决定 A 的走向', options: [] } as never,
        },
        'run-b': {
          runId: 'run-b',
          runTitle: '推演 Beta',
          nodeId: 'node-b',
          nodeTitle: '分支 B',
          realDepth: 1,
          prompt: { summary: '请决定 B 的走向', options: [] } as never,
        },
      },
    });

    render(<DeepInquiryFocusStrip />);
    expect(screen.getByTestId('agent-di-focus-strip').getAttribute('data-focus-run-id')).toBe(
      'run-a',
    );
    expect(screen.getByTestId('agent-di-focus-branch-summary').textContent).toContain('分支 A');
    const switcher = screen.getByTestId('agent-di-focus-switcher');
    expect(switcher.textContent).toContain('+1');

    fireEvent.click(switcher);
    fireEvent.click(await screen.findByTestId('agent-di-focus-switch-run-b'));
    expect(screen.getByTestId('agent-di-focus-strip').getAttribute('data-focus-run-id')).toBe(
      'run-b',
    );
    expect(screen.getByTestId('agent-di-focus-branch-summary').textContent).toContain('分支 B');
  });

  it('U6: debounces concurrent IPC event refreshes (180ms) and clears background retry indicator on recovery', async () => {
    vi.useFakeTimers();
    ensureDeepInquiryEventSubscription(useAppStore);
    expect(emitStreamEvent).not.toBeNull();

    const runA = makeRun('run-a');
    const runB = makeRun('run-b', { retryingCardsCount: 0 });
    mockBridge.listRuns.mockResolvedValue({ ok: true, runs: [runA, runB] });
    useAppStore.setState({
      diRuns: [runA, runB],
      diCurrentRunId: 'run-a',
    });

    // Burst 6 IPC status events across run-a & run-b -> coalesced on 180ms trailing debounce
    for (let i = 0; i < 3; i++) {
      emitStreamEvent!({ kind: 'card-status-changed', projectPath: PROJECT_PATH, runId: 'run-a' });
      emitStreamEvent!({ kind: 'card-status-changed', projectPath: PROJECT_PATH, runId: 'run-b' });
    }
    expect(mockBridge.listRuns).toHaveBeenCalledTimes(0);
    expect(mockBridge.getRunDetail).toHaveBeenCalledTimes(0);

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(mockBridge.listRuns).toHaveBeenCalledTimes(1);
    expect(mockBridge.getRunDetail).toHaveBeenCalledTimes(1);

    // Background run-b retries card-9, then recovers via sister-delta while run-a is active
    emitStreamEvent!({
      kind: 'card-retrying',
      projectPath: PROJECT_PATH,
      runId: 'run-b',
      cardId: 'card-9',
    });
    expect(useAppStore.getState().diRuns.find((r) => r.runId === 'run-b')?.retryingCardsCount).toBe(
      1,
    );

    emitStreamEvent!({
      kind: 'sister-delta',
      projectPath: PROJECT_PATH,
      runId: 'run-b',
      cardId: 'card-9',
      deltaText: 'recovered token',
    });
    expect(useAppStore.getState().diRuns.find((r) => r.runId === 'run-b')?.retryingCardsCount).toBe(
      0,
    );
  });

  it('U7 & U8: isolates per-run/card/reading drafts, queues concurrent handoffs, persists streaming snapshots, and detects active Deep Reading in CloseBehaviorDialog', () => {
    // Per-run & per-card draft isolation
    useAppStore
      .getState()
      .diPatchRunDraft('run-a', { decisionNote: 'Draft A', detailTab: 'divergence' });
    useAppStore
      .getState()
      .diPatchRunDraft('run-b', { decisionNote: 'Draft B', detailTab: 'report' });
    useAppStore.getState().diPatchCardDraft('run-a', 'card-1', { steerText: 'Steer A1' });
    useAppStore.getState().diPatchCardDraft('run-b', 'card-1', { steerText: 'Steer B1' });
    useAppStore.getState().diPatchReadingDraft('read-a', { focusPrompt: 'Focus A' });
    useAppStore.getState().diPatchReadingDraft('read-b', { focusPrompt: 'Focus B' });

    expect(useAppStore.getState().diRunDraftByRunId['run-a']?.decisionNote).toBe('Draft A');
    expect(useAppStore.getState().diRunDraftByRunId['run-b']?.decisionNote).toBe('Draft B');
    expect(
      useAppStore.getState().diCardDraftByKey[sisterStreamKey('run-a', 'card-1')]?.steerText,
    ).toBe('Steer A1');
    expect(
      useAppStore.getState().diCardDraftByKey[sisterStreamKey('run-b', 'card-1')]?.steerText,
    ).toBe('Steer B1');
    expect(useAppStore.getState().diReadingDraftBySessionId['read-a']?.focusPrompt).toBe('Focus A');
    expect(useAppStore.getState().diReadingDraftBySessionId['read-b']?.focusPrompt).toBe('Focus B');

    // Concurrent multi-target handoffs do not overwrite each other
    dispatchDeepCreativeHandoff({ target: 'leader_chat', prompt: 'Chat handoff' });
    dispatchDeepCreativeHandoff({ target: 'deep_read_dag', materialId: 'mat-1' });
    expect(consumeDeepCreativeHandoff(['leader_chat'])?.prompt).toBe('Chat handoff');
    expect(consumeDeepCreativeHandoff(['deep_read_dag'])?.materialId).toBe('mat-1');

    // U8 streaming snapshot persistence & rehydration
    useAppStore.getState().diApplyStreamEvent({
      kind: 'sister-delta',
      projectPath: PROJECT_PATH,
      runId: 'run-stream',
      cardId: 'card-s',
      deltaText: 'Live persisted prose',
    });
    runProjectResets();
    useAppStore.setState({ currentProject: { path: PROJECT_PATH, name: 'Wave 3B' } as never });
    useAppStore.getState().diHydrateOpenTabs();
    expect(useAppStore.getState().diStreamingByCard[sisterStreamKey('run-stream', 'card-s')]).toBe(
      'Live persisted prose',
    );

    // U8 CloseBehaviorDialog active Deep Reading & background run detection
    expect(selectHasActiveTrayWork({ diReadingSessions: [{ status: 'running' }] })).toBe(true);
    expect(selectHasActiveTrayWork({ diReadingActionBusyBySessionId: { 'r-1': true } })).toBe(true);
    expect(selectHasActiveTrayWork({ diReadingStartingCount: 1 })).toBe(true);
    expect(
      selectHasActiveTrayWork({ diDetailByRunId: { r1: { run: { status: 'running' } } } }),
    ).toBe(true);
    expect(
      selectHasActiveTrayWork({ diRuns: [{ status: 'running', archivedAtMs: 1_700_000_000_000 }] }),
    ).toBe(false);
  });

  it('3B-1 & NB3/NB4/NB5: syncs cached details on diLoadRuns, clears tray activity, prefers shadowSlotUsage, sets tablist on list, and prunes persisted streams', async () => {
    const runningBg = makeRun('run-bg', { status: 'running' });
    const runningDel = makeRun('run-del', { status: 'running' });
    useAppStore.setState({
      diRuns: [runningBg, runningDel],
      diCurrentRunId: 'run-bg',
      diCurrentDetail: makeDetail('run-bg', { run: runningBg }),
      diDetailByRunId: {
        'run-bg': makeDetail('run-bg', { run: runningBg }),
        'run-del': makeDetail('run-del', { run: runningDel }),
      },
    });
    expect(selectHasActiveTrayWork(useAppStore.getState())).toBe(true);

    // Backend reports run-bg completed, run-del deleted, and authoritative shadowSlotUsage 3/4
    const completedBg = makeRun('run-bg', { status: 'completed' });
    mockBridge.listRuns.mockResolvedValue({
      ok: true,
      runs: [completedBg],
      shadowSlotUsage: { activeCount: 3, maxConcurrent: 4, activeRunIds: ['x1', 'x2', 'x3'] },
    });
    await useAppStore.getState().diLoadRuns();

    expect(useAppStore.getState().diDetailByRunId['run-bg']?.run?.status).toBe('completed');
    expect(useAppStore.getState().diDetailByRunId['run-del']).toBeUndefined();
    expect(selectHasActiveTrayWork(useAppStore.getState())).toBe(false);

    // Authoritative diRuns & archivedAtMs guard in selectHasActiveTrayWork
    expect(
      selectHasActiveTrayWork({
        diRuns: [{ runId: 'r1', status: 'completed' }],
        diDetailByRunId: { r1: { run: { runId: 'r1', status: 'running' } } },
        diCurrentDetail: { run: { runId: 'r1', status: 'running' } },
      }),
    ).toBe(false);
    expect(
      selectHasActiveTrayWork({
        diCurrentDetail: {
          run: { runId: 'r2', status: 'running', archivedAtMs: 1_700_000_000_000 },
        },
        diDetailByRunId: {
          r2: { run: { runId: 'r2', status: 'running', archivedAtMs: 1_700_000_000_000 } },
        },
      }),
    ).toBe(false);

    // NB3 + NB5: DeepCreativeRunTabs prefers diShadowSlotUsage (3/4) & places role="tablist" on __list
    useAppStore.setState({ diOpenRunIds: ['run-bg'] });
    render(<DeepCreativeRunTabs />);
    const outerBar = screen.getByTestId('di-open-tabs-bar');
    expect(outerBar.getAttribute('role')).toBeNull();
    expect(outerBar.querySelector('.di-open-tabs-bar__list')?.getAttribute('role')).toBe('tablist');
    expect(screen.getByTestId('di-shadow-slots-badge').textContent).toContain('3/4');

    // NB4: pruning completed card streaming in diOpenRun updates sessionStorage
    vi.useFakeTimers();
    useAppStore.getState().diApplyStreamEvent({
      kind: 'sister-delta',
      projectPath: PROJECT_PATH,
      runId: 'run-bg',
      cardId: 'card-1',
      deltaText: 'Draft stream text',
    });
    expect(readPersistedStreamingByCard(PROJECT_PATH)[sisterStreamKey('run-bg', 'card-1')]).toBe(
      'Draft stream text',
    );
    mockBridge.getRunDetail.mockResolvedValueOnce(
      makeDetail('run-bg', {
        run: completedBg,
        cards: [{ cardId: 'card-1', status: 'completed', sealedBodyMarkdown: 'Final' } as never],
      }),
    );
    await useAppStore.getState().diOpenRun('run-bg');
    vi.advanceTimersByTime(1600);
    expect(
      readPersistedStreamingByCard(PROJECT_PATH)[sisterStreamKey('run-bg', 'card-1')],
    ).toBeUndefined();
  });

  it('3B-2: background reading events, DAG actions, and diStartReading do NOT hijack Inquiry mode', async () => {
    const startDef = deferred<DeepReadingDetailResult>();
    const dagActionDef = deferred<{
      ok: boolean;
      graph?: unknown;
      session?: DeepReadingSessionSummary;
    }>();
    mockBridge.startReading = vi.fn().mockReturnValue(startDef.promise);
    mockBridge.readingDagAction = vi.fn().mockReturnValue(dagActionDef.promise);

    useAppStore.setState({
      diWorkbenchMode: 'read',
      diCurrentRunId: null,
      diCurrentReadingId: null,
      diRuns: [makeRun('run-a')],
      diReadingSessions: [makeReadingSession('read-a')],
      diReadingDetailBySessionId: { 'read-a': makeReadingDetail('read-a') },
    });

    // Start reading on Reading home, then immediately switch to Inquiry run-a
    const pStart = useAppStore.getState().diStartReading({ docIds: ['doc-1'] });
    await useAppStore.getState().diOpenRun('run-a');
    expect(useAppStore.getState().diWorkbenchMode).toBe('inquiry');

    startDef.resolve(makeReadingDetail('read-new'));
    await pStart;
    expect(useAppStore.getState().diWorkbenchMode).toBe('inquiry');
    expect(useAppStore.getState().diCurrentRunId).toBe('run-a');
    expect(useAppStore.getState().diOpenReadingIds).toContain('read-new');

    // Background reading-turn-updated refreshes cached reading detail without switching to 'read'
    mockBridge.getReadingDetail.mockResolvedValueOnce(
      makeReadingDetail('read-a', { currentPageText: 'Updated silently' }),
    );
    useAppStore.getState().diApplyStreamEvent({
      kind: 'reading-turn-updated',
      projectPath: PROJECT_PATH,
      readingSessionId: 'read-a',
    });
    await waitFor(() => {
      expect(useAppStore.getState().diReadingDetailBySessionId['read-a']?.currentPageText).toBe(
        'Updated silently',
      );
    });
    expect(useAppStore.getState().diWorkbenchMode).toBe('inquiry');

    // Background diRunReadingDagAction resolves while user is in Inquiry -> stays in Inquiry
    const pDag = useAppStore.getState().diRunReadingDagAction({
      action: 'reread',
      sessionId: 'read-a',
      nodeId: 'n1',
    });
    dagActionDef.resolve({ ok: true, session: makeReadingSession('read-a', { turnCount: 3 }) });
    await pDag;
    expect(useAppStore.getState().diWorkbenchMode).toBe('inquiry');
  });

  it('3B-3: isolates readingDagReqSeq per session and guards background diUpdateLimits tree loads with focusOnly', async () => {
    const dagADef = deferred<{ ok: boolean; graph?: unknown }>();
    const dagBDef = deferred<{ ok: boolean; graph?: unknown }>();
    const gapTreeDef = deferred<{ ok: boolean; tree?: unknown }>();
    mockBridge.readingDagAction = vi
      .fn()
      .mockImplementation(({ sessionId }: { sessionId: string }) =>
        sessionId === 'read-a' ? dagADef.promise : dagBDef.promise,
      );
    mockBridge.updateLimits = vi.fn().mockResolvedValue({ ok: true, run: makeRun('run-b') });
    mockBridge.getLivingGapTree = vi.fn().mockReturnValue(gapTreeDef.promise);

    useAppStore.setState({
      diWorkbenchMode: 'read',
      diCurrentReadingId: 'read-a',
      diReadingSessions: [makeReadingSession('read-a'), makeReadingSession('read-b')],
      diRuns: [makeRun('run-a'), makeRun('run-b')],
      diCurrentRunId: 'run-a',
    });

    const pDagA = useAppStore.getState().diLoadReadingDagGraph('read-a');
    expect(useAppStore.getState().diReadingDagLoading).toBe(true);
    const pDagB = useAppStore.getState().diLoadReadingDagGraph('read-b');

    const graphB = { sessionId: 'read-b', nodes: [], edges: [] };
    const graphA = { sessionId: 'read-a', nodes: [], edges: [] };
    dagBDef.resolve({ ok: true, graph: graphB });
    await pDagB;
    expect(useAppStore.getState().diReadingDagGraphBySessionId['read-b']).toEqual(graphB);
    expect(useAppStore.getState().diReadingDagLoading).toBe(true);

    dagADef.resolve({ ok: true, graph: graphA });
    await pDagA;
    expect(useAppStore.getState().diReadingDagGraph).toEqual(graphA);
    expect(useAppStore.getState().diReadingDagLoading).toBe(false);

    // Updating limits on background run-b while viewing run-a must NOT wedge diLivingGapTreeLoading
    await useAppStore.getState().diUpdateLimits({
      runId: 'run-b',
      patch: { unlimitedCeiling: true },
    });
    expect(useAppStore.getState().diLivingGapTreeLoading).toBe(false);
    gapTreeDef.resolve({ ok: false });
  });

  it('3B-4: living_gap_tree handoff patches resolved targetRunId draft without mutating previous run draft', async () => {
    const runA = makeRun('run-a');
    const runB = makeRun('run-b');
    mockBridge.listRuns.mockResolvedValue({ ok: true, runs: [runA, runB] });
    useAppStore.setState({
      diWorkbenchMode: 'inquiry',
      diRuns: [runA, runB],
      diCurrentRunId: 'run-a',
      diCurrentDetail: makeDetail('run-a', { run: runA }),
      diDetailByRunId: {
        'run-a': makeDetail('run-a', { run: runA }),
        'run-b': makeDetail('run-b', { run: runB }),
      },
      diRunDraftByRunId: {
        'run-a': { detailTab: 'report' },
        'run-b': { detailTab: 'sisters' },
      },
    });

    render(<DeepInquiryWorkbench />);
    act(() => {
      dispatchDeepCreativeHandoff({ target: 'living_gap_tree', runId: 'run-b' });
    });

    await waitFor(() => {
      expect(useAppStore.getState().diCurrentRunId).toBe('run-b');
      expect(useAppStore.getState().diRunDraftByRunId['run-b']?.detailTab).toBe('dag');
    });
    expect(useAppStore.getState().diRunDraftByRunId['run-a']?.detailTab).toBe('report');
  });
});
