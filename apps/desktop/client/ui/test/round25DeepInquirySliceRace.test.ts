// @vitest-environment jsdom
import { createStore, type StoreApi } from 'zustand/vanilla';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CardBoardRunView,
  DeepInquiryDesktopApi,
  DeepInquiryDetailResult,
  DeepInquiryListResult,
  DeepInquiryRunSummary,
  DeepReadingDetailResult,
  DeepReadingListResult,
  DeepReadingSessionSummary,
} from '@closure/shared-contracts';
import {
  useDeepInquiryStore,
  type DeepInquiryState as DeepInquirySlice,
} from '../src/shared/store/deepInquiryStore';
import { createDomainStoreProxy } from './helpers/domainStoreProxy';
import { runProjectResets } from '../src/shared/store/resetRegistry';

type TestStoreState = DeepInquirySlice & {
  currentProject: { path: string } | null;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRunSummary(
  projectPath: string,
  runId: string,
  overrides: Partial<DeepInquiryRunSummary> = {},
): DeepInquiryRunSummary {
  return {
    runId,
    projectPath,
    slug: `slug-${runId}`,
    mode: 'research',
    title: `Run ${runId}`,
    rootQuestion: `Question for ${runId}`,
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'running',
    currentPhase: 'cards',
    dualLoopRound: 1,
    activeSistersCount: 1,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 1000,
    unlimitedCeiling: false,
    softCeilingTokens: 100_000,
    leaseHealth: 'healthy',
    artifactDirRelPath: `research/${runId}`,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_001_000,
    ...overrides,
  };
}

function makeRunDetail(
  projectPath: string,
  runId: string,
  title: string,
  overrides: Partial<DeepInquiryDetailResult> = {},
): DeepInquiryDetailResult {
  return {
    ok: true,
    run: makeRunSummary(projectPath, runId, { title }),
    nodes: [],
    edges: [],
    cards: [],
    contradictions: [],
    divergenceOptions: [],
    consultations: [],
    steerReceipts: [],
    sources: [],
    narrativeReportMarkdown: title,
    ...overrides,
  };
}

function makeReadingSession(
  projectPath: string,
  sessionId: string,
  title: string,
  overrides: Partial<DeepReadingSessionSummary> = {},
): DeepReadingSessionSummary {
  return {
    sessionId,
    projectPath,
    slug: `read-${sessionId}`,
    title,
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
  projectPath: string,
  sessionId: string,
  title: string,
  overrides: Partial<DeepReadingDetailResult> = {},
): DeepReadingDetailResult {
  return {
    ok: true,
    session: makeReadingSession(projectPath, sessionId, title),
    outline: [],
    currentPageText: title,
    currentPhysicalPage: 1,
    turns: [],
    ...overrides,
  };
}

function makeCardBoard(runId: string, title = 'Board'): CardBoardRunView {
  return {
    ok: true,
    runId,
    title,
    status: 'running',
    cards: [],
  };
}

function createMockBridge(overrides: Partial<DeepInquiryDesktopApi> = {}): DeepInquiryDesktopApi {
  return {
    createRun: vi.fn().mockResolvedValue({ ok: true }),
    listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
    getRunDetail: vi.fn().mockResolvedValue({ ok: false, error: 'not stubbed' }),
    controlRun: vi.fn().mockResolvedValue({ ok: true }),
    sendSteerMessage: vi.fn().mockResolvedValue({ ok: true }),
    markSeen: vi.fn().mockResolvedValue({ ok: true }),
    submitDecision: vi.fn().mockResolvedValue({ ok: true }),
    consultCard: vi.fn().mockResolvedValue({ ok: true }),
    promoteConsultation: vi.fn().mockResolvedValue({
      ok: true,
      nodes: [],
      edges: [],
      cards: [],
      contradictions: [],
      divergenceOptions: [],
      consultations: [],
      steerReceipts: [],
      sources: [],
    }),
    stageApplyPlan: vi.fn().mockResolvedValue({ ok: true, stagedCount: 1 }),
    startReading: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
    runReadingAction: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
    listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
    getReadingDetail: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
    promoteNoteToInquiry: vi.fn().mockResolvedValue({ ok: true }),
    dispatchCardBoard: vi
      .fn()
      .mockResolvedValue({ ok: true, runId: 'cb-1', title: 'Board', status: 'running', cards: [] }),
    onEvent: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  };
}

function createTestStore(initialProjectPath: string | null = '/proj/A'): StoreApi<TestStoreState> {
  return createDomainStoreProxy<TestStoreState>(useDeepInquiryStore, ['currentProject'], {
    currentProject: initialProjectPath ? { path: initialProjectPath } : null,
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('Round 25 (P1C21) — deepInquirySlice cross-project race & out-of-order refresh guards', () => {
  let mockBridge: DeepInquiryDesktopApi;

  beforeEach(() => {
    mockBridge = createMockBridge();
    vi.stubGlobal('closureDesktop', { deepInquiry: mockBridge });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('diStartReading cross-project & epoch isolation', () => {
    it('does not fall into else branch and clobber Project B busy/error state when Project A startReading succeeds after switch', async () => {
      const startDef = deferred<DeepReadingDetailResult>();
      mockBridge.startReading = vi.fn().mockReturnValue(startDef.promise);

      const store = createTestStore('/proj/A');
      const pending = store.getState().diStartReading({ docIds: ['doc-a'], title: 'A Book' });
      expect(store.getState().diReadingActionBusy).toBe(true);

      // Switch to Project B which has its own active reading action & error sentinel
      store.setState({
        currentProject: { path: '/proj/B' },
        diReadingActionBusy: true,
        diReadingError: 'proj-b-sentinel-error',
        diCurrentReadingId: 'read-b',
        diReadingSessions: [makeReadingSession('/proj/B', 'read-b', 'B Session')],
      });

      startDef.resolve(makeReadingDetail('/proj/A', 'read-a', 'A Session'));
      const result = await pending;

      expect(result?.ok).toBe(true);
      const state = store.getState();
      expect(state.diReadingActionBusy).toBe(true);
      expect(state.diReadingError).toBe('proj-b-sentinel-error');
      expect(state.diCurrentReadingId).toBe('read-b');
      expect(state.diReadingSessions.map((s) => s.sessionId)).toEqual(['read-b']);
    });

    it('does not pollute Project B when Project A startReading returns ok:false or rejects', async () => {
      const failDef = deferred<DeepReadingDetailResult>();
      const rejectDef = deferred<DeepReadingDetailResult>();
      mockBridge.startReading = vi
        .fn()
        .mockReturnValueOnce(failDef.promise)
        .mockReturnValueOnce(rejectDef.promise);

      const store = createTestStore('/proj/A');
      const p1 = store.getState().diStartReading({ docIds: ['doc-a1'] });
      const p2 = store.getState().diStartReading({ docIds: ['doc-a2'] });

      store.setState({
        currentProject: { path: '/proj/B' },
        diReadingActionBusy: true,
        diReadingError: 'proj-b-error',
      });

      failDef.resolve({ ok: false, error: 'proj-a-returned-error', turns: [] });
      rejectDef.reject(new Error('proj-a-rejected-error'));

      await Promise.all([p1, p2]);

      expect(store.getState().diReadingActionBusy).toBe(true);
      expect(store.getState().diReadingError).toBe('proj-b-error');
    });

    it('drops stale Project A startReading after same-path reopen (registerProjectReset bumps epoch)', async () => {
      const startDef = deferred<DeepReadingDetailResult>();
      mockBridge.startReading = vi.fn().mockReturnValue(startDef.promise);

      const store = createTestStore('/proj/A');
      const pending = store.getState().diStartReading({ docIds: ['doc-a'] });

      // Simulate same-path project reset (e.g. sandbox 00000 reset or A -> B -> A)
      runProjectResets();
      expect(store.getState().diReadingActionBusy).toBe(false);

      startDef.resolve(makeReadingDetail('/proj/A', 'read-stale', 'Stale A'));
      await pending;

      expect(store.getState().diCurrentReadingId).toBeNull();
      expect(store.getState().diCurrentReadingDetail).toBeNull();
      expect(store.getState().diReadingSessions).toEqual([]);
      expect(store.getState().diReadingError).toBeNull();
    });
  });

  describe('all async actions guard catch errors & late writes across project switch and epoch reopen', () => {
    it('prevents catch error pollution across all mutation actions when switching from A to B', async () => {
      const createDef = deferred<never>();
      const controlDef = deferred<never>();
      const steerDef = deferred<never>();
      const decisionDef = deferred<never>();
      const consultDef = deferred<never>();
      const promoteConsultDef = deferred<never>();
      const stageDef = deferred<never>();
      const runReadingDef = deferred<never>();
      const promoteNoteDef = deferred<never>();

      mockBridge.createRun = vi.fn().mockReturnValue(createDef.promise);
      mockBridge.controlRun = vi.fn().mockReturnValue(controlDef.promise);
      mockBridge.sendSteerMessage = vi.fn().mockReturnValue(steerDef.promise);
      mockBridge.submitDecision = vi.fn().mockReturnValue(decisionDef.promise);
      mockBridge.consultCard = vi.fn().mockReturnValue(consultDef.promise);
      mockBridge.promoteConsultation = vi.fn().mockReturnValue(promoteConsultDef.promise);
      mockBridge.stageApplyPlan = vi.fn().mockReturnValue(stageDef.promise);
      mockBridge.runReadingAction = vi.fn().mockReturnValue(runReadingDef.promise);
      mockBridge.promoteNoteToInquiry = vi.fn().mockReturnValue(promoteNoteDef.promise);

      const store = createTestStore('/proj/A');
      const calls = [
        store.getState().diCreateRun({ rootQuestion: 'Q' }),
        store.getState().diControlRun({ runId: 'r-a', action: 'pause' }),
        store.getState().diSendSteer({ runId: 'r-a', message: 'hi', intent: 'refocus' }),
        store.getState().diSubmitDecision({ runId: 'r-a', selectedOptionIds: ['opt-1'] }),
        store.getState().diConsultCard({ runId: 'r-a', cardId: 'c-1', question: 'why' }),
        store.getState().diPromoteConsultation({ runId: 'r-a', consultationId: 'cons-1' }),
        store.getState().diStageApplyPlan({ runId: 'r-a', candidateIds: ['cand-1'] }),
        store.getState().diRunReadingAction({ sessionId: 'rs-a', actionKind: 'overview' }),
        store
          .getState()
          .diPromoteNoteToInquiry({ sessionId: 'rs-a', turnId: 't-1', rootQuestion: 'Q' }),
      ];

      // Switch to Project B with clean / sentinel state
      runProjectResets();
      store.setState({
        currentProject: { path: '/proj/B' },
        diRunsError: 'b-runs-sentinel',
        diDetailError: 'b-detail-sentinel',
        diReadingError: 'b-reading-sentinel',
        diReadingActionBusy: true,
      });

      createDef.reject(new Error('A create failed'));
      controlDef.reject(new Error('A control failed'));
      steerDef.reject(new Error('A steer failed'));
      decisionDef.reject(new Error('A decision failed'));
      consultDef.reject(new Error('A consult failed'));
      promoteConsultDef.reject(new Error('A promoteConsult failed'));
      stageDef.reject(new Error('A stage failed'));
      runReadingDef.reject(new Error('A readingAction failed'));
      promoteNoteDef.reject(new Error('A promoteNote failed'));

      const results = await Promise.all(calls);
      expect(results.every((r) => r === null)).toBe(true);

      const state = store.getState();
      expect(state.diRunsError).toBe('b-runs-sentinel');
      expect(state.diDetailError).toBe('b-detail-sentinel');
      expect(state.diReadingError).toBe('b-reading-sentinel');
      expect(state.diReadingActionBusy).toBe(true);
    });

    it('drops late success writes after same-path reopen (epoch mismatch) for mutation actions', async () => {
      const createDef = deferred<{ ok: boolean; run: DeepInquiryRunSummary }>();
      const markSeenDef = deferred<{ ok: boolean }>();
      const readingActionDef = deferred<DeepReadingDetailResult>();
      const promoteNoteDef = deferred<{ ok: boolean; run: DeepInquiryRunSummary }>();
      const cardBoardDef = deferred<CardBoardRunView>();

      mockBridge.createRun = vi.fn().mockReturnValue(createDef.promise);
      mockBridge.markSeen = vi.fn().mockReturnValue(markSeenDef.promise);
      mockBridge.runReadingAction = vi.fn().mockReturnValue(readingActionDef.promise);
      mockBridge.promoteNoteToInquiry = vi.fn().mockReturnValue(promoteNoteDef.promise);
      mockBridge.dispatchCardBoard = vi.fn().mockReturnValue(cardBoardDef.promise);

      const store = createTestStore('/proj/A');
      const pCreate = store.getState().diCreateRun({ rootQuestion: 'Q' });
      const pSeen = store.getState().diMarkRunSeen('run-1');
      const pAction = store
        .getState()
        .diRunReadingAction({ sessionId: 'rs-1', actionKind: 'overview' });
      const pPromote = store
        .getState()
        .diPromoteNoteToInquiry({ sessionId: 'rs-1', rootQuestion: 'Q2' });
      const pBoard = store.getState().diDispatchCardBoard({ rootQuestion: 'Board Q' });

      // Same-path reopen: projectPath stays '/proj/A', but reset bumped projectEpoch
      runProjectResets();
      store.setState({
        diRuns: [makeRunSummary('/proj/A', 'run-1', { unreadResults: 5 })],
        diReadingActionBusy: true,
        diReadingError: 'fresh-epoch-error',
      });

      createDef.resolve({ ok: true, run: makeRunSummary('/proj/A', 'run-stale') });
      markSeenDef.resolve({ ok: true });
      readingActionDef.resolve(makeReadingDetail('/proj/A', 'rs-1', 'Stale Action'));
      promoteNoteDef.resolve({ ok: true, run: makeRunSummary('/proj/A', 'run-promoted-stale') });
      cardBoardDef.resolve(makeCardBoard('cb-stale', 'Stale Board'));

      await Promise.all([pCreate, pSeen, pAction, pPromote, pBoard]);

      const state = store.getState();
      expect(state.diRuns.map((r) => r.runId)).toEqual(['run-1']);
      expect(state.diRuns[0].unreadResults).toBe(5);
      expect(state.diReadingActionBusy).toBe(true);
      expect(state.diReadingError).toBe('fresh-epoch-error');
      expect(state.diCurrentRunId).toBeNull();
      expect(state.diCardBoardsByRunId).toEqual({});
      expect(mockBridge.getRunDetail).not.toHaveBeenCalled();
    });
  });

  describe('diApplyStreamEvent concurrent out-of-order refresh & reset invalidation', () => {
    it('discards stale out-of-order responses for diLoadRuns and diRefreshCurrentRun triggered by concurrent stream events', async () => {
      const listDef1 = deferred<DeepInquiryListResult>();
      const listDef2 = deferred<DeepInquiryListResult>();
      const detailDef1 = deferred<DeepInquiryDetailResult>();
      const detailDef2 = deferred<DeepInquiryDetailResult>();

      mockBridge.listRuns = vi
        .fn()
        .mockReturnValueOnce(listDef1.promise)
        .mockReturnValueOnce(listDef2.promise);
      mockBridge.getRunDetail = vi
        .fn()
        .mockReturnValueOnce(detailDef1.promise)
        .mockReturnValueOnce(detailDef2.promise);

      const store = createTestStore('/proj/A');
      store.setState({
        diCurrentRunId: 'run-1',
        diCardBoardsByRunId: { 'run-1': makeCardBoard('run-1', 'Initial') },
      });

      // Two rapid stream events trigger two concurrent pairs of diLoadRuns + diRefreshCurrentRun
      store.getState().diApplyStreamEvent({
        kind: 'card-status-changed',
        projectPath: '/proj/A',
        runId: 'run-1',
      });
      store.getState().diApplyStreamEvent({
        kind: 'card-status-changed',
        projectPath: '/proj/A',
        runId: 'run-1',
      });

      expect(mockBridge.listRuns).toHaveBeenCalledTimes(2);
      expect(mockBridge.getRunDetail).toHaveBeenCalledTimes(2);

      // Newer (#2) resolves FIRST
      listDef2.resolve({
        ok: true,
        runs: [makeRunSummary('/proj/A', 'run-1', { title: 'Newer List', status: 'completed' })],
      });
      detailDef2.resolve(
        makeRunDetail('/proj/A', 'run-1', 'Newer Detail', {
          run: makeRunSummary('/proj/A', 'run-1', { title: 'Newer Detail', status: 'completed' }),
        }),
      );
      await flushMicrotasks();

      expect(store.getState().diRuns[0]?.title).toBe('Newer Detail');
      expect(store.getState().diCurrentDetail?.narrativeReportMarkdown).toBe('Newer Detail');
      expect(store.getState().diCardBoardsByRunId['run-1']?.status).toBe('completed');
      expect(store.getState().diRunsLoading).toBe(false);

      // Older (#1) resolves SECOND (out-of-order) -> must be ignored
      listDef1.resolve({
        ok: true,
        runs: [makeRunSummary('/proj/A', 'run-1', { title: 'Stale List', status: 'running' })],
      });
      detailDef1.resolve(
        makeRunDetail('/proj/A', 'run-1', 'Stale Detail', {
          run: makeRunSummary('/proj/A', 'run-1', { title: 'Stale Detail', status: 'running' }),
        }),
      );
      await flushMicrotasks();

      expect(store.getState().diRuns[0]?.title).toBe('Newer Detail');
      expect(store.getState().diCurrentDetail?.narrativeReportMarkdown).toBe('Newer Detail');
      expect(store.getState().diCardBoardsByRunId['run-1']?.status).toBe('completed');
    });

    it('discards stale out-of-order responses and late errors for diLoadReadingSessions and diOpenReadingSession triggered by reading-turn-updated', async () => {
      const sessionsDef1 = deferred<DeepReadingListResult>();
      const sessionsDef2 = deferred<DeepReadingListResult>();
      const detailDef1 = deferred<DeepReadingDetailResult>();
      const detailDef2 = deferred<DeepReadingDetailResult>();

      mockBridge.listReadingSessions = vi
        .fn()
        .mockReturnValueOnce(sessionsDef1.promise)
        .mockReturnValueOnce(sessionsDef2.promise);
      mockBridge.getReadingDetail = vi
        .fn()
        .mockReturnValueOnce(detailDef1.promise)
        .mockReturnValueOnce(detailDef2.promise);

      const store = createTestStore('/proj/A');
      store.setState({ diCurrentReadingId: 'read-1' });

      store.getState().diApplyStreamEvent({
        kind: 'reading-turn-updated',
        projectPath: '/proj/A',
        readingSessionId: 'read-1',
      });
      store.getState().diApplyStreamEvent({
        kind: 'reading-turn-updated',
        projectPath: '/proj/A',
        readingSessionId: 'read-1',
      });

      expect(mockBridge.listReadingSessions).toHaveBeenCalledTimes(2);
      expect(mockBridge.getReadingDetail).toHaveBeenCalledTimes(2);

      // Newer (#2) resolves FIRST
      sessionsDef2.resolve({
        ok: true,
        sessions: [
          makeReadingSession('/proj/A', 'read-1', 'Newer Reading Sessions', { turnCount: 3 }),
        ],
      });
      detailDef2.resolve(
        makeReadingDetail('/proj/A', 'read-1', 'Newer Reading Detail', {
          session: makeReadingSession('/proj/A', 'read-1', 'Newer Reading Detail', {
            turnCount: 3,
          }),
          currentPhysicalPage: 12,
        }),
      );
      await flushMicrotasks();

      expect(store.getState().diReadingSessions[0]?.turnCount).toBe(3);
      expect(store.getState().diCurrentReadingDetail?.currentPageText).toBe('Newer Reading Detail');
      expect(store.getState().diCurrentReadingDetail?.currentPhysicalPage).toBe(12);
      expect(store.getState().diReadingError).toBeNull();

      // Older (#1) resolves/rejects SECOND -> must be completely discarded
      sessionsDef1.reject(new Error('Stale sessions error'));
      detailDef1.resolve(
        makeReadingDetail('/proj/A', 'read-1', 'Stale Reading Detail', {
          session: makeReadingSession('/proj/A', 'read-1', 'Stale Reading Detail', {
            turnCount: 1,
          }),
          currentPhysicalPage: 2,
        }),
      );
      await flushMicrotasks();

      expect(store.getState().diReadingSessions[0]?.turnCount).toBe(3);
      expect(store.getState().diCurrentReadingDetail?.currentPageText).toBe('Newer Reading Detail');
      expect(store.getState().diCurrentReadingDetail?.currentPhysicalPage).toBe(12);
      expect(store.getState().diReadingError).toBeNull();
    });

    it('invalidates all 4 in-flight read refreshes and inline cardBoard refresh on registerProjectReset even when reopening same path & ids', async () => {
      const listDef = deferred<DeepInquiryListResult>();
      const runDetailDef = deferred<DeepInquiryDetailResult>();
      const cardBoardDetailDef = deferred<DeepInquiryDetailResult>();
      const readingListDef = deferred<DeepReadingListResult>();
      const readingDetailDef = deferred<DeepReadingDetailResult>();

      mockBridge.listRuns = vi.fn().mockReturnValue(listDef.promise);
      mockBridge.getRunDetail = vi
        .fn()
        .mockReturnValueOnce(runDetailDef.promise)
        .mockReturnValueOnce(cardBoardDetailDef.promise);
      mockBridge.listReadingSessions = vi.fn().mockReturnValue(readingListDef.promise);
      mockBridge.getReadingDetail = vi.fn().mockReturnValue(readingDetailDef.promise);

      const store = createTestStore('/proj/A');
      store.setState({
        diCurrentRunId: 'run-1',
        diCurrentReadingId: 'read-1',
        diCardBoardsByRunId: { 'board-run': makeCardBoard('board-run', 'Old Board') },
      });

      const pRuns = store.getState().diLoadRuns();
      const pRunDetail = store.getState().diRefreshCurrentRun();
      store.getState().diApplyStreamEvent({
        kind: 'card-status-changed',
        projectPath: '/proj/A',
        runId: 'board-run',
      });
      const pReadingList = store.getState().diLoadReadingSessions();
      const pReadingDetail = store.getState().diOpenReadingSession('read-1');

      // Reset project (simulates switch away and back, or same-path reopen) and restore same IDs
      runProjectResets();
      store.setState({
        currentProject: { path: '/proj/A' },
        diCurrentRunId: 'run-1',
        diCurrentReadingId: 'read-1',
        diCardBoardsByRunId: { 'board-run': makeCardBoard('board-run', 'Fresh Board') },
      });

      listDef.resolve({ ok: true, runs: [makeRunSummary('/proj/A', 'stale-run')] });
      runDetailDef.resolve(makeRunDetail('/proj/A', 'run-1', 'Stale Current Run'));
      cardBoardDetailDef.resolve(
        makeRunDetail('/proj/A', 'board-run', 'Stale Board Detail', {
          run: makeRunSummary('/proj/A', 'board-run', { status: 'completed' }),
        }),
      );
      readingListDef.resolve({
        ok: true,
        sessions: [makeReadingSession('/proj/A', 'stale-read', 'Stale')],
      });
      readingDetailDef.resolve(makeReadingDetail('/proj/A', 'read-1', 'Stale Reading Detail'));

      await Promise.all([pRuns, pRunDetail, pReadingList, pReadingDetail]);
      await flushMicrotasks();

      const state = store.getState();
      expect(state.diRuns).toEqual([]);
      expect(state.diCurrentDetail).toBeNull();
      expect(state.diCardBoardsByRunId['board-run']?.status).toBe('running');
      expect(state.diReadingSessions).toEqual([]);
      expect(state.diCurrentReadingDetail).toBeNull();
    });

    it('clears diDetailLoading when diRefreshCurrentRun supersedes an in-flight diOpenRun', async () => {
      const openDef = deferred<DeepInquiryDetailResult>();
      const refreshDef = deferred<DeepInquiryDetailResult>();
      mockBridge.getRunDetail = vi
        .fn()
        .mockReturnValueOnce(openDef.promise)
        .mockReturnValueOnce(refreshDef.promise);

      const store = createTestStore('/proj/A');
      const pOpen = store.getState().diOpenRun('run-1');
      expect(store.getState().diDetailLoading).toBe(true);

      const pRefresh = store.getState().diRefreshCurrentRun();
      refreshDef.resolve(makeRunDetail('/proj/A', 'run-1', 'Fresh Refresh'));
      await pRefresh;

      expect(store.getState().diDetailLoading).toBe(false);
      expect(store.getState().diCurrentDetail?.narrativeReportMarkdown).toBe('Fresh Refresh');

      openDef.resolve(makeRunDetail('/proj/A', 'run-1', 'Stale Open'));
      await pOpen;

      expect(store.getState().diCurrentDetail?.narrativeReportMarkdown).toBe('Fresh Refresh');
    });
  });
});
