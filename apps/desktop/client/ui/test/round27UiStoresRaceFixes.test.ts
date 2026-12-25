// @vitest-environment jsdom
import { createStore, type StoreApi } from 'zustand/vanilla';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChapterDerivationStatusEntry,
  CraftCard,
  CraftCardPatchResult,
  CraftCardReviewResult,
  LintClassifyResult,
  LintFixPatch,
  LintFullReport,
  LintScanFullResult,
  ReExtractChapterResult,
} from '@closure/shared-contracts';
import { useLintStore, type LintState as LintSlice } from '../src/shared/store/lintStore';
import { createDomainStoreProxy } from './helpers/domainStoreProxy';
import {
  createChapterDerivationSlice,
  type ChapterDerivationSlice,
} from '../src/shared/store/chapterDerivationSlice';
import { useCraftStore, type CraftState as CraftSlice } from '../src/shared/store/craftStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useToastStore } from '../src/shared/store/toastStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

function makeLintReport(tag: string): LintFullReport {
  return {
    chapters: [
      {
        chapterId: `ch-${tag}`,
        issues: [],
        densityIssues: [],
        summary: { total: 0, high: 0, medium: 0, low: 0, visibleChars: 10 },
        upstream: { repo: 'r', commit: 'c', ruleVersion: tag },
      },
    ],
    generatedAt: '2026-11-27T00:00:00.000Z',
    stats: { chapters: 1, total: 0, high: 0, medium: 0, low: 0, densityIssues: 0 },
  };
}

function makeLintPatch(projectPath: string, chapterId = 'ch-001'): LintFixPatch {
  return {
    chapterId,
    filePath: `${projectPath}/chapters/${chapterId}.md`,
    ruleId: 'mechanical-zero-width',
    span: { line: 1, column: 1, endLine: 1, endColumn: 2 },
    replacements: [''],
  };
}

function makeLintScan(projectPath: string, tag: string): LintScanFullResult {
  return {
    ok: true,
    report: makeLintReport(tag),
    chapterFiles: [
      { chapterId: `ch-${tag}`, title: tag, filePath: `${projectPath}/chapters/ch-${tag}.md` },
    ],
    fixPatches: [makeLintPatch(projectPath, `ch-${tag}`)],
    skipped: [],
  };
}

function makeDcRecord(
  projectPath: string,
  activityId: string,
  overrides: Partial<ResearchActivityRecord> = {},
): ResearchActivityRecord {
  return {
    activityId,
    projectPath,
    researchRunId: `run-${activityId}`,
    title: `Title ${activityId}`,
    goal: `Goal ${activityId}`,
    status: 'researching',
    phase: 'researching',
    premiseRevision: 1,
    premiseHistory: [{ revision: 1, text: 'init', atMs: 1_000 }],
    sources: [],
    cards: [],
    decisions: [],
    reportArtifactKeys: [],
    budgetFacts: {
      roundsCommitted: 1,
      modelAttemptsAdmitted: 1,
      totalTokensSettled: 10,
      hasUnknownUsage: false,
      wallElapsedMs: 10,
    },
    unreadResultCount: 2,
    modelRefs: {
      coordinator: { keyId: 'k', modelId: 'm-coord' },
      research: { keyId: 'k', modelId: 'm-research' },
      synthesis: { keyId: 'k', modelId: 'm-synth' },
      review: { keyId: 'k', modelId: 'm-review' },
    },
    budgets: {
      maxRoundsPerCard: 6,
      maxModelAttemptsPerCard: 3,
      maxTotalTokens: 10_000,
      wallTimeMs: 120_000,
      maxConcurrentCardTasks: 2,
    },
    budgetLineage: { lineageId: 'lin-1', issuer: 'desktop-main' },
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    ...overrides,
  };
}

function makeDcReceipt(
  activityId: string,
  requestId: string,
  text = 'msg',
): ResearchActivityMessageReceipt {
  return {
    messageId: `${activityId}\0${requestId}`,
    activityId,
    requestId,
    scope: 'question',
    text,
    status: 'pending',
    createdAtMs: 1_500,
    updatedAtMs: 1_500,
  };
}

function makeCraftCard(cardId: string, overrides: Partial<CraftCard> = {}): CraftCard {
  return {
    cardId,
    category: 'qingxu',
    termId: 'term-1',
    title: `Card ${cardId}`,
    claim: { condensed: `Claim ${cardId}`, points: [], scenarios: [], counterexamples: [] },
    tags: [],
    teachings: [],
    dispute: false,
    status: 'pending_review',
    rejectReason: null,
    confidence: 0.9,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
    ...overrides,
  };
}

// ── 1. lintSlice ─────────────────────────────────────────────────────────────

type LintTestState = LintSlice & {
  currentProject: { path?: string } | null;
  resolvedLocale: string;
  flushDirty?: () => Promise<{ failed: string[]; error?: string }>;
  reloadFile: (path: string) => Promise<void>;
};

describe('Round 27 (P1C23) — lintSlice projectEpoch & scan/classify/apply seq guards', () => {
  let lintScanFullSpy: ReturnType<typeof vi.fn>;
  let lintClassifySpy: ReturnType<typeof vi.fn>;
  let lintApplyFixSpy: ReturnType<typeof vi.fn>;
  let reloadFileSpy: ReturnType<typeof vi.fn>;

  function createLintStore(initialPath: string | null = '/proj/A'): StoreApi<LintTestState> {
    return createDomainStoreProxy<LintTestState>(
      useLintStore,
      ['currentProject', 'resolvedLocale', 'reloadFile'],
      {
        currentProject: initialPath ? { path: initialPath } : null,
        resolvedLocale: 'en-US',
        reloadFile: reloadFileSpy,
      },
    );
  }

  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    lintScanFullSpy = vi.fn();
    lintClassifySpy = vi.fn();
    lintApplyFixSpy = vi.fn();
    reloadFileSpy = vi.fn(async () => undefined);
    vi.stubGlobal('closureDesktop', {
      lint: {
        lintScanFull: lintScanFullSpy,
        lintClassify: lintClassifySpy,
        lintApplyFix: lintApplyFixSpy,
        lintModelProbe: vi.fn(async () => ({ available: true })),
      },
    });
  });

  afterEach(() => {
    useToastStore.setState({ toasts: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('drops stale Project A runLintScan and runLintClassify after project switch and same-path reopen', async () => {
    const scanADef = deferred<LintScanFullResult>();
    const classifyADef = deferred<LintClassifyResult>();
    const scanReopenDef = deferred<LintScanFullResult>();
    lintScanFullSpy
      .mockReturnValueOnce(scanADef.promise)
      .mockReturnValueOnce(scanReopenDef.promise);
    lintClassifySpy.mockReturnValueOnce(classifyADef.promise);

    const store = createLintStore('/proj/A');
    store.setState({ lintReport: makeLintReport('initial-A') });

    const pScanA = store.getState().runLintScan();
    const pClassifyA = store.getState().runLintClassify();
    expect(store.getState().lintScanning).toBe(true);
    expect(store.getState().lintClassifying).toBe(true);

    // Switch to Project B with its own report & active loading flags
    runProjectResets();
    const reportB = makeLintReport('B');
    store.setState({
      currentProject: { path: '/proj/B' },
      lintReport: reportB,
      lintScanning: true,
      lintClassifying: true,
    });

    scanADef.resolve(makeLintScan('/proj/A', 'stale-A'));
    classifyADef.resolve({
      verdicts: [{ ruleId: 'stale', truePositiveRatio: 1, note: '' }],
      degraded: false,
    });
    await Promise.all([pScanA, pClassifyA]);

    expect(store.getState().lintReport).toBe(reportB);
    expect(store.getState().lintClassifyResult).toBeNull();
    expect(store.getState().lintScanning).toBe(true);
    expect(store.getState().lintClassifying).toBe(true);
    expect(useToastStore.getState().toasts).toEqual([]);

    // Same-path reopen on /proj/B: projectPath stays identical, projectEpoch bumps
    const pScanBeforeReopen = store.getState().runLintScan();
    runProjectResets();
    store.setState({ lintScanning: true });

    scanReopenDef.reject(new Error('stale-reopen-boom'));
    await pScanBeforeReopen;

    expect(store.getState().lintScanning).toBe(true);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('prevents out-of-order runLintScan from overwriting newer scan result', async () => {
    const scan1 = deferred<LintScanFullResult>();
    const scan2 = deferred<LintScanFullResult>();
    lintScanFullSpy.mockReturnValueOnce(scan1.promise).mockReturnValueOnce(scan2.promise);

    const store = createLintStore('/proj/A');
    const p1 = store.getState().runLintScan();
    const p2 = store.getState().runLintScan();

    scan2.resolve(makeLintScan('/proj/A', 'newer'));
    await p2;
    expect(store.getState().lintReport?.chapters[0]?.chapterId).toBe('ch-newer');
    expect(store.getState().lintScanning).toBe(false);

    scan1.resolve(makeLintScan('/proj/A', 'older'));
    await p1;
    expect(store.getState().lintReport?.chapters[0]?.chapterId).toBe('ch-newer');
  });

  it('guards runLintApplyFix and runLintSinglePatchFix across project switch and same-path reopen without clearing new lintApplying or reloading/rescanning', async () => {
    const applyADef = deferred<{
      ok: true;
      results: Array<{ chapterId: string; filePath: string; written: boolean }>;
    }>();
    const singlePatchDef = deferred<{
      ok: true;
      results: Array<{ chapterId: string; filePath: string; written: boolean }>;
    }>();
    lintApplyFixSpy
      .mockReturnValueOnce(applyADef.promise)
      .mockReturnValueOnce(singlePatchDef.promise);

    const store = createLintStore('/proj/A');
    const patchA = makeLintPatch('/proj/A', 'ch-001');
    store.setState({
      lintReport: makeLintReport('A'),
      lintFixPatches: [patchA],
      lintSelectedChapterIds: ['ch-001'],
    });

    const pApplyA = store.getState().runLintApplyFix();
    expect(store.getState().lintApplying).toBe(true);
    await flushMicrotasks();
    expect(lintApplyFixSpy).toHaveBeenCalledTimes(1);

    // Switch to Project B which is actively applying its own fix
    runProjectResets();
    store.setState({
      currentProject: { path: '/proj/B' },
      lintApplying: true,
    });

    applyADef.resolve({
      ok: true,
      results: [{ chapterId: 'ch-001', filePath: patchA.filePath, written: true }],
    });
    await pApplyA;

    expect(store.getState().lintApplying).toBe(true);
    expect(reloadFileSpy).not.toHaveBeenCalled();
    expect(lintScanFullSpy).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toEqual([]);

    // Same-path reopen during runLintSinglePatchFix rejection
    const pSingle = store.getState().runLintSinglePatchFix(makeLintPatch('/proj/B', 'ch-001'));
    await flushMicrotasks();
    expect(lintApplyFixSpy).toHaveBeenCalledTimes(2);
    runProjectResets();
    store.setState({ lintApplying: true });

    singlePatchDef.reject(new Error('stale-single-patch-error'));
    const ok = await pSingle;

    expect(ok).toBe(false);
    expect(store.getState().lintApplying).toBe(true);
    expect(reloadFileSpy).not.toHaveBeenCalled();
    expect(lintScanFullSpy).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('aborts executeLintApplyFix if project switches during flushDirty before invoking lintApplyFix IPC', async () => {
    const flushDef = deferred<{ failed: string[]; error?: string }>();
    const store = createLintStore('/proj/A');
    store.setState({
      flushDirty: vi.fn().mockReturnValue(flushDef.promise),
    });

    const pSingle = store.getState().runLintSinglePatchFix(makeLintPatch('/proj/A', 'ch-001'));
    runProjectResets();
    store.setState({ currentProject: { path: '/proj/B' }, lintApplying: true });

    flushDef.resolve({ failed: ['ch-001'], error: 'disk-busy' });
    const ok = await pSingle;

    expect(ok).toBe(false);
    expect(lintApplyFixSpy).not.toHaveBeenCalled();
    expect(store.getState().lintApplying).toBe(true);
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});

// ── 3. chapterDerivationSlice ────────────────────────────────────────────────

type ChapterDerivTestState = ChapterDerivationSlice & {
  currentProject: { path?: string; projectId?: string; isSandboxShowcase?: boolean } | null;
  resolvedLocale: string;
  agentSessionId?: string | null;
  switchAgentSession: (sessionId: string) => Promise<void>;
};

describe('Round 27 (P1C23) — chapterDerivationSlice projectEpoch single-flight lock & queryStatus seq guards', () => {
  let statusSpy: ReturnType<typeof vi.fn>;
  let reExtractSpy: ReturnType<typeof vi.fn>;
  let listStaleSpy: ReturnType<typeof vi.fn>;

  function createChapterStore(
    initialPath: string | null = '/proj/A',
  ): StoreApi<ChapterDerivTestState> {
    return createStore<ChapterDerivTestState>()((set, get, api) => ({
      currentProject: initialPath ? { path: initialPath } : null,
      resolvedLocale: 'zh-CN',
      agentSessionId: 'session-1',
      switchAgentSession: vi.fn(async () => undefined),
      ...createChapterDerivationSlice(set, get, api),
    }));
  }

  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    statusSpy = vi.fn(async () => ({ chapters: [] as ChapterDerivationStatusEntry[] }));
    reExtractSpy = vi.fn(async () => ({ ok: true }));
    listStaleSpy = vi.fn(async () => []);
    vi.stubGlobal('closureDesktop', {
      chapter: {
        chapterDerivationStatus: statusSpy,
        reExtractChapter: reExtractSpy,
        listStaleChapters: listStaleSpy,
      },
    });
  });

  afterEach(() => {
    useToastStore.setState({ toasts: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('prevents Project A ch-001 finally from clearing Project B identical ch-001 single-flight lock on both resolve and reject', async () => {
    const reExtractADef = deferred<ReExtractChapterResult>();
    const reExtractBDef = deferred<ReExtractChapterResult>();
    reExtractSpy
      .mockReturnValueOnce(reExtractADef.promise)
      .mockReturnValueOnce(reExtractBDef.promise);

    const store = createChapterStore('/proj/A');
    const pA = store.getState().reExtractChapterDerivation('ch-001');
    expect(store.getState().chapterReExtracting['ch-001']).toBe(true);
    expect(store.getState().syncingStaleChapterIds).toEqual(['ch-001']);

    // Switch to Project B (resets slice state + bumps projectEpoch) and start ch-001 re-extract there
    runProjectResets();
    store.setState({ currentProject: { path: '/proj/B' } });
    const pB = store.getState().reExtractChapterDerivation('ch-001');
    expect(store.getState().chapterReExtracting['ch-001']).toBe(true);
    expect(store.getState().syncingStaleChapterIds).toEqual(['ch-001']);
    expect(reExtractSpy).toHaveBeenCalledTimes(2);

    // Project A's ch-001 finishes while Project B's ch-001 is still in flight
    reExtractADef.resolve({ ok: true });
    await pA;

    // Project B's single-flight lock MUST stay intact!
    expect(store.getState().chapterReExtracting['ch-001']).toBe(true);
    expect(store.getState().syncingStaleChapterIds).toEqual(['ch-001']);

    // Duplicate trigger in Project B while B is still in flight is still blocked by single-flight lock
    await store.getState().reExtractChapterDerivation('ch-001');
    expect(reExtractSpy).toHaveBeenCalledTimes(2);

    // Project B finishes -> now lock clears cleanly
    reExtractBDef.resolve({ ok: true });
    await pB;
    expect(store.getState().chapterReExtracting['ch-001']).toBeUndefined();
    expect(store.getState().syncingStaleChapterIds).toEqual([]);
  });

  it('prevents stale epoch ch-001 rejection from clearing new epoch ch-001 lock after same-path reopen', async () => {
    const oldDef = deferred<ReExtractChapterResult>();
    const newDef = deferred<ReExtractChapterResult>();
    reExtractSpy.mockReturnValueOnce(oldDef.promise).mockReturnValueOnce(newDef.promise);

    const store = createChapterStore('/proj/A');
    const pOld = store.getState().reExtractChapterDerivation('ch-001');

    // Same-path reopen bumps projectEpoch
    runProjectResets();
    const pNew = store.getState().reExtractChapterDerivation('ch-001');
    expect(store.getState().chapterReExtracting['ch-001']).toBe(true);

    oldDef.reject(new Error('old-epoch-failure'));
    await pOld;

    expect(store.getState().chapterReExtracting['ch-001']).toBe(true);
    expect(useToastStore.getState().toasts).toEqual([]);

    newDef.resolve({ ok: true });
    await pNew;
    expect(store.getState().chapterReExtracting['ch-001']).toBeUndefined();
  });

  it('guards queryStatus against out-of-order resolves, stale errors, same-path reopen, and canonical path normalization', async () => {
    const q1 = deferred<{ chapters: ChapterDerivationStatusEntry[] }>();
    const q2 = deferred<{ chapters: ChapterDerivationStatusEntry[] }>();
    const qReopen = deferred<{ chapters: ChapterDerivationStatusEntry[] }>();
    statusSpy
      .mockReturnValueOnce(q1.promise)
      .mockReturnValueOnce(q2.promise)
      .mockReturnValueOnce(qReopen.promise);

    const store = createChapterStore('C:\\Proj\\A\\');
    const p1 = store.getState().loadChapterDerivationStatus();
    const p2 = store.getState().loadChapterDerivationStatus();

    // Canonical path variant of the SAME project should still be accepted by q2
    store.setState({ currentProject: { path: 'c:/proj/a' } });

    q2.resolve({
      chapters: [
        { chapterId: 'ch-fresh', summaryPresent: true, synopsisStale: false, stale: false },
      ],
    });
    await p2;
    expect(Object.keys(store.getState().chapterDerivationByChapter)).toEqual(['ch-fresh']);

    // Older q1 resolves late -> discarded by statusReqSeq
    q1.resolve({
      chapters: [
        { chapterId: 'ch-stale', summaryPresent: false, synopsisStale: true, stale: true },
      ],
    });
    await p1;
    expect(Object.keys(store.getState().chapterDerivationByChapter)).toEqual(['ch-fresh']);

    // Same-path reopen invalidates in-flight qReopen
    const pReopen = store.getState().loadChapterDerivationStatus();
    runProjectResets();
    qReopen.resolve({
      chapters: [
        { chapterId: 'ch-ghost', summaryPresent: true, synopsisStale: false, stale: false },
      ],
    });
    await pReopen;
    expect(store.getState().chapterDerivationByChapter).toEqual({});
  });
});

// ── 4. craftSlice ────────────────────────────────────────────────────────────

type CraftTestState = CraftSlice & {
  currentProject: { projectId?: string; path: string } | null;
  activePage: string;
};

describe('Round 27 (P1C23) — craftSlice patchCraftCard & reviewCraftCard detail-switch / close guards', () => {
  let listCardsSpy: ReturnType<typeof vi.fn>;
  let getCardSpy: ReturnType<typeof vi.fn>;
  let patchCardSpy: ReturnType<typeof vi.fn>;
  let reviewCardSpy: ReturnType<typeof vi.fn>;

  function createCraftStore(): StoreApi<CraftTestState> {
    return createDomainStoreProxy<CraftTestState>(useCraftStore, ['currentProject', 'activePage'], {
      currentProject: { projectId: '00001', path: '/proj/A' },
      activePage: 'craft',
    });
  }

  beforeEach(() => {
    listCardsSpy = vi.fn(async () => []);
    getCardSpy = vi.fn(async (input: { cardId: string }) => makeCraftCard(input.cardId));
    patchCardSpy = vi.fn();
    reviewCardSpy = vi.fn();
    vi.stubGlobal('closureDesktop', {
      craft: {
        craftCardList: listCardsSpy,
        craftCardGet: getCardSpy,
        craftCardPatch: patchCardSpy,
        craftCardReview: reviewCardSpy,
        craftMergeReviewList: vi.fn(async () => []),
        craftTermList: vi.fn(async () => []),
        craftDistillStatus: vi.fn(async () => []),
      },
      assets: {
        listMaterials: vi.fn(async () => []),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not pull craftCardDetail back to card-A when switching to card-B during patchCraftCard or reviewCraftCard, and preserves card-B load', async () => {
    const patchADef = deferred<CraftCardPatchResult>();
    const reviewADef = deferred<CraftCardReviewResult>();
    const loadBDef = deferred<CraftCard | null>();

    patchCardSpy.mockReturnValueOnce(patchADef.promise);
    reviewCardSpy.mockReturnValueOnce(reviewADef.promise);
    getCardSpy.mockImplementation(async (input: { cardId: string }) => {
      if (input.cardId === 'card-B') return loadBDef.promise;
      return makeCraftCard(input.cardId);
    });

    const store = createCraftStore();
    await store.getState().loadCraftCard('card-A');
    expect(store.getState().craftCardDetailId).toBe('card-A');

    // Start both patch & review on card-A
    const pPatchA = store.getState().patchCraftCard('card-A', { title: 'Updated A' });
    const pReviewA = store
      .getState()
      .reviewCraftCard({ cardId: 'card-A', status: 'verified' } as never);

    // User switches to card-B (loadCraftCard('card-B') is now in flight)
    const pLoadB = store.getState().loadCraftCard('card-B');
    expect(store.getState().craftCardDetailId).toBe('card-B');

    // Card-A patch resolves while card-B is selected & still loading -> must NOT overwrite detail or abort card-B's load
    patchADef.resolve({ ok: true, card: makeCraftCard('card-A', { title: 'Updated A' }) });
    await pPatchA;

    expect(store.getState().craftCardDetailId).toBe('card-B');
    expect(store.getState().craftCardDetail?.title).not.toBe('Updated A');

    // Card-B load finishes -> MUST still succeed (not aborted by stale detailReqSeq bump!)
    const cardB = makeCraftCard('card-B', { title: 'Fresh Card B' });
    loadBDef.resolve(cardB);
    await pLoadB;

    expect(store.getState().craftCardDetailId).toBe('card-B');
    expect(store.getState().craftCardDetail).toBe(cardB);
    expect(store.getState().craftCardDetailLoading).toBe(false);
    // Card-A review resolves AFTER card-B is already loaded -> must NOT pull craftCardDetail back to card-A
    reviewADef.resolve({ ok: true, card: makeCraftCard('card-A', { status: 'verified' }) });
    await pReviewA;
    expect(store.getState().craftCardDetailId).toBe('card-B');
    expect(store.getState().craftCardDetail).toBe(cardB);
    expect(listCardsSpy).toHaveBeenCalled();
  });

  it('does not reopen craftCardDetail when user closes detail panel (clearCraftCard) before patchCraftCard or reviewCraftCard resolves', async () => {
    const patchDef = deferred<CraftCardPatchResult>();
    const reviewDef = deferred<CraftCardReviewResult>();
    patchCardSpy.mockReturnValueOnce(patchDef.promise);
    reviewCardSpy.mockReturnValueOnce(reviewDef.promise);

    const store = createCraftStore();
    await store.getState().loadCraftCard('card-A');

    const pPatch = store.getState().patchCraftCard('card-A', { title: 'Patched A' });
    const pReview = store
      .getState()
      .reviewCraftCard({ cardId: 'card-A', status: 'verified' } as never);

    store.getState().clearCraftCard();
    expect(store.getState().craftCardDetailId).toBeNull();
    expect(store.getState().craftCardDetail).toBeNull();

    patchDef.resolve({ ok: true, card: makeCraftCard('card-A', { title: 'Patched A' }) });
    reviewDef.resolve({ ok: true, card: makeCraftCard('card-A', { status: 'verified' }) });
    await Promise.all([pPatch, pReview]);
    expect(store.getState().craftCardDetailId).toBeNull();
    expect(store.getState().craftCardDetail).toBeNull();
  });

  it('updates craftCardDetail normally when the same card remains open throughout patchCraftCard and reviewCraftCard', async () => {
    patchCardSpy.mockResolvedValueOnce({
      ok: true,
      card: makeCraftCard('card-A', { title: 'Patched A' }),
    });
    reviewCardSpy.mockResolvedValueOnce({
      ok: true,
      card: makeCraftCard('card-A', { status: 'verified' }),
    });

    const store = createCraftStore();
    await store.getState().loadCraftCard('card-A');

    await store.getState().patchCraftCard('card-A', { title: 'Patched A' });
    expect(store.getState().craftCardDetail?.title).toBe('Patched A');

    await store.getState().reviewCraftCard({ cardId: 'card-A', status: 'verified' } as never);
    expect(store.getState().craftCardDetail?.status).toBe('verified');
  });
});
