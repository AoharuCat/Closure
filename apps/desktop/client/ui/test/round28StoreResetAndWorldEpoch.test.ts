// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { createStore, type StoreApi } from 'zustand/vanilla';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CraftCard,
  CraftCardDeleteResult,
  CraftCardPatchResult,
  CraftCardReviewResult,
  CraftCardSummary,
  CraftDistillLedger,
  CraftMergeReview,
  CraftTerm,
  CustomWorldTableDef,
  CustomWorldTableDetail,
  DeconApproveReviewResult,
  DeconCreateResult,
  DeconJob,
  DeconJobDetail,
  DeconProductRow,
  DeconReportMeta,
  DeconReportRow,
  MutateCustomWorldTableResult,
  WorldSimDashboardState,
  WorldSimV2ApplyStarterPackResult,
  WorldSimV2OverrideItemResult,
  WorldSimV2PromoteCharacterResult,
  WorldSimV2RollbackLastTickResult,
  WorldSimV2RunManualTickResult,
  WorldSimV2SetAutonomyModeResult,
} from '@closure/shared-contracts';
import {
  useDeconStore,
  DECON_EVENT_DEBOUNCE_MS,
  type DeconState as DeconSlice,
} from '../src/shared/store/deconStore';
import {
  CRAFT_EVENT_DEBOUNCE_MS,
  useCraftStore,
  type CraftState as CraftSlice,
} from '../src/shared/store/craftStore';
import {
  useWorldStateStore,
  type WorldStateState as WorldStateSlice,
} from '../src/shared/store/worldStateStore';
import { useMaterialsStore } from '../src/shared/store/materialsStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import type { SidebarPanel } from '../src/shared/store/types';

vi.mock('../src/features/top-bar/TopBar', () => ({ TopBar: () => null }));
vi.mock('../src/pages/projects/ProjectsPage', () => ({ ProjectsPage: () => null }));
vi.mock('../src/pages/workspace/WorkspacePage', () => ({ WorkspacePage: () => null }));
vi.mock('../src/features/command-palette/CommandPalette', () => ({ CommandPalette: () => null }));
vi.mock('../src/shared/components/Toast', () => ({ Toast: () => null }));
vi.mock('../src/shared/components/ConfirmDialog', () => ({ ConfirmDialog: () => null }));
vi.mock('../src/features/observability/ObservabilityNoticeBar', () => ({
  ObservabilityIncidentPrompts: () => null,
  ObservabilityNoticeBar: () => null,
}));
vi.mock('../src/shared/hooks/useToolEvents', () => ({ useToolEvents: () => {} }));
vi.mock('../src/shared/hooks/useCloseGuard', () => ({ useCloseGuard: () => {} }));
vi.mock('../src/features/tour/tourStore', () => {
  const state = { active: false, stepIndex: 0 };
  const useTourStore = Object.assign((sel: (s: typeof state) => unknown) => sel(state), {
    getState: () => state,
    setState: () => {},
    subscribe: () => () => {},
  });
  return {
    useOnboardingActionBridge: () => {},
    useTourStore,
  };
});
vi.mock('../src/features/model-settings/useAntigravityAutoProvision', () => ({
  isShowcaseSandboxReadOnly: () => false,
  useAntigravityAutoProvision: () => {},
}));

import { App } from '../src/app/App';
import { useAppStore } from '../src/shared/store/appStore';
import { createDomainStoreProxy } from './helpers/domainStoreProxy';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDeconJob(jobId: string, over: Partial<DeconJob> = {}): DeconJob {
  return {
    jobId,
    materialRef: 'project:mat-r18',
    tier: 'fine',
    dimensions: ['qingxu'],
    status: 'done',
    budget: { totalTokens: null, perPass: {} },
    cost: { totalTokens: 100, calls: 1, byPass: {}, estimated: false },
    materialContentHash: `sha256:${'a'.repeat(64)}`,
    derivedHash: `sha256:${'b'.repeat(64)}`,
    error: null,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
    ...over,
  };
}

function makeDeconDetail(jobId: string): DeconJobDetail {
  return {
    job: makeDeconJob(jobId),
    passStates: [],
    chapterLabels: {},
    fresh: true,
    canon: [],
    dictionary: null,
    entities: [],
    reviews: [],
    reportCounts: { book_reading: 1 },
  };
}

function makeDeconReport(jobId: string, contentMd: string): DeconReportRow {
  return {
    jobId,
    kind: 'book_reading',
    unit: 'all',
    contentMd,
    anchors: [],
    dimension: null,
    updatedAt: '2026-11-27T00:00:00.000Z',
  };
}

function makeCraftSummary(cardId: string, title = `Title ${cardId}`): CraftCardSummary {
  return {
    cardId,
    category: 'qingxu',
    termId: 'term-1',
    termName: '张力',
    title,
    condensed: 'R18 private summary',
    tags: ['r18'],
    status: 'pending_review',
    dispute: false,
    confidence: 0.9,
    teachingCount: 1,
    staleTeachingCount: 0,
    materialIds: ['mat-r18'],
    rejectReason: null,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
  };
}

function makeCraftCard(cardId: string, title = `Title ${cardId}`): CraftCard {
  return {
    cardId,
    category: 'qingxu',
    termId: 'term-1',
    title,
    claim: { condensed: 'R18 private claim', points: [], scenarios: [], counterexamples: [] },
    tags: ['r18'],
    teachings: [],
    dispute: false,
    status: 'pending_review',
    rejectReason: null,
    confidence: 0.9,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
  };
}

function makeSimDashboard(
  tag: string,
  mode: 'off' | 'guided' | 'autonomous' = 'guided',
): WorldSimDashboardState {
  return {
    projectPath: '/proj/A',
    configuredAutonomyMode: mode,
    effectiveAutonomyMode: mode,
    isLegacySilentFallback: false,
    latestStoryTime: tag === 'fresh' ? 10 : 3,
    activeActorsCount: 2,
    pendingClocksCount: 1,
    activeRumorCount: 0,
    lastTickId: `tick-${tag}`,
    items: [],
    actors: [],
    recentAuditLogs: [],
  } as unknown as WorldSimDashboardState;
}

function makeCustomTableDetail(tableId: string, name: string): CustomWorldTableDetail {
  return {
    tableId,
    name,
    columns: [],
    rows: [],
  } as unknown as CustomWorldTableDetail;
}

// ── 1. deconSlice project reset & in-flight R18 leak prevention ──────────────

type DeconTestState = DeconSlice & { activePage: string };

describe('Round 28 (P1C24) — deconSlice project reset & stale in-flight discard', () => {
  let deconBridge: Record<string, ReturnType<typeof vi.fn>>;

  function createDeconStore(): StoreApi<DeconTestState> {
    return createDomainStoreProxy<DeconTestState>(useDeconStore, ['activePage'], {
      activePage: 'decon',
    });
  }

  beforeEach(() => {
    deconBridge = {
      deconList: vi.fn(async () => []),
      deconGet: vi.fn(async () => null),
      deconCreate: vi.fn(),
      deconStart: vi.fn(),
      deconPause: vi.fn(),
      deconCancel: vi.fn(),
      deconDelete: vi.fn(),
      deconApproveReview: vi.fn(),
      deconConfirmRerun: vi.fn(),
      deconProducts: vi.fn(async () => ({ fresh: true, products: [] })),
      deconReports: vi.fn(async () => ({ fresh: true, list: [], report: null })),
      deconExportStyle: vi.fn(async () => ({ ok: true, writtenSections: [] })),
    };
    vi.stubGlobal('closureDesktop', { decon: deconBridge });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('clears all R18/project decon cache, errors, intent, progress and cancels pending burstTimer on runProjectResets', async () => {
    const store = createDeconStore();
    const r18Report = makeDeconReport('decon-r18', '# R18 私有拆书报告');
    const r18Meta: DeconReportMeta = {
      kind: 'book_reading',
      unit: 'all',
      dimension: null,
      updatedAt: '2026-11-27T00:00:00.000Z',
    };
    store.setState({
      deconWizardOpen: true,
      deconJobsLoaded: true,
      deconJobs: [makeDeconJob('decon-r18')],
      deconJobsLoading: true,
      deconJobsError: 'old-jobs-err',
      deconSelectedJobId: 'decon-r18',
      deconDetail: makeDeconDetail('decon-r18'),
      deconDetailLoading: true,
      deconDetailError: 'old-detail-err',
      deconReportMetas: [r18Meta],
      deconReportMetasLoadedFor: 'decon-r18',
      deconReportsLoading: true,
      deconReportCache: { 'decon-r18:book_reading:all': r18Report },
      deconReportContent: r18Report,
      deconReportContentKey: 'book_reading:all',
      deconReportContentLoading: true,
      deconProducts: {
        'decon-r18:*': [
          {
            jobId: 'decon-r18',
            pass: 'p4:qingxu',
            unit: 'ch:1',
            payload: { secret: 'r18' },
            updatedAt: '2026-11-27T00:00:00.000Z',
          },
        ],
      },
      deconProductsLoading: true,
      deconProgress: {
        'decon-r18': {
          jobId: 'decon-r18',
          status: 'running',
          pass: 'p2',
          unit: '1',
          elapsedMs: 1000,
        },
      },
      deconMaterialIntent: { materialId: 'mat-r18', scope: 'project', projectId: '00001' },
    });

    // Schedule terminal burst timer before switching project
    store
      .getState()
      .handleDeconProgress({ jobId: 'decon-r18', status: 'done', pass: null } as never);

    runProjectResets();

    const s = store.getState();
    expect(s.deconWizardOpen).toBe(false);
    expect(s.deconJobsLoaded).toBe(false);
    expect(s.deconJobs).toEqual([]);
    expect(s.deconJobsLoading).toBe(false);
    expect(s.deconJobsError).toBeNull();
    expect(s.deconSelectedJobId).toBeNull();
    expect(s.deconDetail).toBeNull();
    expect(s.deconDetailLoading).toBe(false);
    expect(s.deconDetailError).toBeNull();
    expect(s.deconReportMetas).toEqual([]);
    expect(s.deconReportMetasLoadedFor).toBeNull();
    expect(s.deconReportsLoading).toBe(false);
    expect(s.deconReportCache).toEqual({});
    expect(s.deconReportContent).toBeNull();
    expect(s.deconReportContentKey).toBeNull();
    expect(s.deconReportContentLoading).toBe(false);
    expect(s.deconProducts).toEqual({});
    expect(s.deconProductsLoading).toBe(false);
    expect(s.deconProgress).toEqual({});
    expect(s.deconMaterialIntent).toBeNull();

    // Cancelled burstTimer must NOT fire after debounce window
    await new Promise((r) => setTimeout(r, DECON_EVENT_DEBOUNCE_MS + 60));
    expect(deconBridge.deconList).not.toHaveBeenCalled();
  });

  it('discards stale in-flight decon reads and mutations after project switch so R18 reports never enter new project', async () => {
    const jobsDef = deferred<DeconJob[]>();
    const detailDef = deferred<DeconJobDetail | null>();
    const metasDef = deferred<{ fresh: boolean; list: DeconReportMeta[]; report: null }>();
    const reportDef = deferred<{
      fresh: boolean;
      list: DeconReportMeta[];
      report: DeconReportRow | null;
    }>();
    const productsDef = deferred<{ fresh: boolean; products: DeconProductRow[] }>();
    const createDef = deferred<DeconCreateResult>();
    const approveDef = deferred<DeconApproveReviewResult>();

    deconBridge.deconList.mockReturnValueOnce(jobsDef.promise);
    deconBridge.deconGet.mockReturnValueOnce(detailDef.promise);
    deconBridge.deconReports
      .mockReturnValueOnce(metasDef.promise)
      .mockReturnValueOnce(reportDef.promise);
    deconBridge.deconProducts.mockReturnValueOnce(productsDef.promise);
    deconBridge.deconCreate.mockReturnValueOnce(createDef.promise);
    deconBridge.deconApproveReview.mockReturnValueOnce(approveDef.promise);

    const store = createDeconStore();
    store.setState({ deconSelectedJobId: 'decon-r18' });

    const pJobs = store.getState().loadDeconJobs(true);
    const pDetail = store.getState().loadDeconJobDetail('decon-r18', true);
    const pMetas = store.getState().loadDeconReportMetas('decon-r18', true);
    const pReport = store.getState().fetchDeconReport('decon-r18', 'book_reading', 'all', true);
    const pProducts = store.getState().fetchDeconProducts('decon-r18');
    const pCreate = store.getState().createDeconJob({
      materialId: 'mat-r18',
      tier: 'fine',
      dimensions: ['qingxu'],
    });
    const pApprove = store.getState().approveDeconReview('decon-r18', 'dictionary');

    // Switch project (all-ages project B)
    runProjectResets();
    deconBridge.deconList.mockClear();
    deconBridge.deconGet.mockClear();
    deconBridge.deconReports.mockClear();

    // All Project A R18 responses arrive late
    jobsDef.resolve([makeDeconJob('decon-r18')]);
    detailDef.resolve(makeDeconDetail('decon-r18'));
    metasDef.resolve({
      fresh: true,
      list: [
        {
          kind: 'book_reading',
          unit: 'all',
          dimension: null,
          updatedAt: '2026-11-27T00:00:00.000Z',
        },
      ],
      report: null,
    });
    reportDef.resolve({
      fresh: true,
      list: [],
      report: makeDeconReport('decon-r18', '# R18 LEAK'),
    });
    productsDef.resolve({
      fresh: true,
      products: [
        {
          jobId: 'decon-r18',
          pass: 'p4:qingxu',
          unit: 'ch:1',
          payload: { r18: true },
          updatedAt: '2026-11-27T00:00:00.000Z',
        },
      ],
    });
    createDef.resolve({
      ok: true,
      job: makeDeconJob('decon-r18-created'),
      inheritedP1: { p1a: false, p1b: false, p1c: false },
      estimate: { totalTokens: 100, byPass: {} },
    });
    approveDef.resolve({
      ok: true,
      review: {
        jobId: 'decon-r18',
        checkpoint: 'dictionary',
        status: 'approved',
        note: null,
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    });

    await Promise.all([pJobs, pDetail, pMetas, pReport, pProducts, pCreate, pApprove]);

    const s = store.getState();
    expect(s.deconJobs).toEqual([]);
    expect(s.deconJobsLoaded).toBe(false);
    expect(s.deconSelectedJobId).toBeNull();
    expect(s.deconDetail).toBeNull();
    expect(s.deconReportMetas).toEqual([]);
    expect(s.deconReportCache).toEqual({});
    expect(s.deconReportContent).toBeNull();
    expect(s.deconProducts).toEqual({});
    // No stale mutation-triggered reloads leaked into Project B
    expect(deconBridge.deconList).not.toHaveBeenCalled();
    expect(deconBridge.deconGet).not.toHaveBeenCalled();
  });
});

// ── 2. craftSlice project reset & in-flight R18 leak prevention ──────────────

type CraftTestState = CraftSlice & {
  currentProject: { projectId?: string; path: string } | null;
  activePage: string;
};

describe('Round 28 (P1C24) — craftSlice project reset & stale in-flight discard', () => {
  let craftBridge: Record<string, ReturnType<typeof vi.fn>>;
  let listMaterialsSpy: ReturnType<typeof vi.fn>;

  function createCraftStore(projectId = '00001', path = '/proj/A'): StoreApi<CraftTestState> {
    return createDomainStoreProxy<CraftTestState>(useCraftStore, ['currentProject', 'activePage'], {
      currentProject: { projectId, path },
      activePage: 'craft',
    });
  }

  beforeEach(() => {
    craftBridge = {
      craftCardList: vi.fn(async () => []),
      craftCardGet: vi.fn(async () => null),
      craftCardPatch: vi.fn(),
      craftCardDelete: vi.fn(),
      craftCardReview: vi.fn(),
      craftMergeReviewList: vi.fn(async () => []),
      craftMergeReviewResolve: vi.fn(),
      craftTermList: vi.fn(async () => []),
      craftTermApprove: vi.fn(),
      craftTermMerge: vi.fn(),
      craftDistillRun: vi.fn(),
      craftDistillStatus: vi.fn(async () => []),
    };
    listMaterialsSpy = vi.fn(async () => []);
    vi.stubGlobal('closureDesktop', {
      craft: craftBridge,
      assets: { listMaterials: listMaterialsSpy },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('clears all craft caches, filters, progress, errors and cancels burstTimer on runProjectResets', async () => {
    const store = createCraftStore('00001', '/proj/A-r18');
    store.setState({
      craftMaterialNamesLoadedForProjectId: '00001',
      craftMaterialNames: { 'mat-r18': 'R18 参考书' },
      craftCardsLoaded: true,
      craftCards: [makeCraftSummary('card-r18', 'R18 手艺卡')],
      craftCardsLoading: true,
      craftCardsError: 'old-err',
      craftCardDetail: makeCraftCard('card-r18', 'R18 手艺卡'),
      craftCardDetailId: 'card-r18',
      craftCardDetailLoading: true,
      craftCardDetailError: 'old-detail-err',
      craftTermsLoaded: true,
      craftTerms: [
        {
          termId: 't-r18',
          category: 'qingxu',
          name: 'R18术语',
          status: 'active',
          mergedInto: null,
          note: null,
        },
      ],
      craftTermsLoading: true,
      craftMergeReviewsLoaded: true,
      craftMergeReviews: [{ reviewId: 'mrev-r18' } as unknown as CraftMergeReview],
      craftMergeReviewsLoading: true,
      craftDistillLedgersLoaded: true,
      craftDistillLedgers: [{ materialId: 'mat-r18' } as unknown as CraftDistillLedger],
      craftActiveReviewId: 'mrev-r18',
      craftMaterialFilter: 'mat-r18',
      craftDistillProgress: {
        'mat-r18': {
          materialId: 'mat-r18',
          status: 'running',
          phase: 'extracting',
          elapsedMs: 500,
        },
      },
    });

    // Schedule terminal burst timer before switching project
    store.getState().handleCraftDistillProgress({
      materialId: 'mat-r18',
      status: 'done',
      phase: null,
      elapsedMs: 1000,
    });

    runProjectResets();

    const s = store.getState();
    expect(s.craftMaterialNamesLoadedForProjectId).toBeNull();
    expect(s.craftMaterialNames).toEqual({});
    expect(s.craftCardsLoaded).toBe(false);
    expect(s.craftCards).toEqual([]);
    expect(s.craftCardsLoading).toBe(false);
    expect(s.craftCardsError).toBeNull();
    expect(s.craftCardDetail).toBeNull();
    expect(s.craftCardDetailId).toBeNull();
    expect(s.craftCardDetailLoading).toBe(false);
    expect(s.craftCardDetailError).toBeNull();
    expect(s.craftTermsLoaded).toBe(false);
    expect(s.craftTerms).toEqual([]);
    expect(s.craftTermsLoading).toBe(false);
    expect(s.craftMergeReviewsLoaded).toBe(false);
    expect(s.craftMergeReviews).toEqual([]);
    expect(s.craftMergeReviewsLoading).toBe(false);
    expect(s.craftDistillLedgersLoaded).toBe(false);
    expect(s.craftDistillLedgers).toEqual([]);
    expect(s.craftActiveReviewId).toBeNull();
    expect(s.craftMaterialFilter).toBeNull();
    expect(s.craftDistillProgress).toEqual({});

    await new Promise((r) => setTimeout(r, CRAFT_EVENT_DEBOUNCE_MS + 60));
    expect(craftBridge.craftCardList).not.toHaveBeenCalled();
    expect(craftBridge.craftDistillStatus).not.toHaveBeenCalled();
  });

  it('discards stale in-flight craft reads and writes after project switch (even when same cardId is opened in new project)', async () => {
    const cardsDef = deferred<CraftCardSummary[]>();
    const cardDef = deferred<CraftCard | null>();
    const termsDef = deferred<CraftTerm[]>();
    const reviewsDef = deferred<CraftMergeReview[]>();
    const ledgersDef = deferred<CraftDistillLedger[]>();
    const patchDef = deferred<CraftCardPatchResult>();
    const reviewDef = deferred<CraftCardReviewResult>();
    const deleteDef = deferred<CraftCardDeleteResult>();

    craftBridge.craftCardList.mockReturnValueOnce(cardsDef.promise);
    craftBridge.craftCardGet.mockReturnValueOnce(cardDef.promise);
    craftBridge.craftTermList.mockReturnValueOnce(termsDef.promise);
    craftBridge.craftMergeReviewList.mockReturnValueOnce(reviewsDef.promise);
    craftBridge.craftDistillStatus.mockReturnValueOnce(ledgersDef.promise);
    craftBridge.craftCardPatch.mockReturnValueOnce(patchDef.promise);
    craftBridge.craftCardReview.mockReturnValueOnce(reviewDef.promise);
    craftBridge.craftCardDelete.mockReturnValueOnce(deleteDef.promise);

    const store = createCraftStore('00001', '/proj/A-r18');

    const pCards = store.getState().loadCraftCards(true);
    const pCard = store.getState().loadCraftCard('card-shared', true);
    const pTerms = store.getState().loadCraftTerms(true);
    const pReviews = store.getState().loadCraftMergeReviews(true);
    const pLedgers = store.getState().loadCraftDistillLedgers(true);
    const pPatch = store.getState().patchCraftCard('card-shared', { title: 'Stale R18 Patch' });
    const pReview = store
      .getState()
      .reviewCraftCard({ cardId: 'card-shared', status: 'verified' } as never);
    const pDelete = store.getState().deleteCraftCard('card-shared');

    // Switch to all-ages Project B and open card-shared there
    runProjectResets();
    const freshCardB = makeCraftCard('card-shared', 'Fresh Project B Card');
    store.setState({
      currentProject: { projectId: '00002', path: '/proj/B-public' },
      craftCardDetailId: 'card-shared',
      craftCardDetail: freshCardB,
    });
    craftBridge.craftCardList.mockClear();

    cardsDef.resolve([makeCraftSummary('card-r18', 'R18 Leak')]);
    cardDef.resolve(makeCraftCard('card-shared', 'R18 Detail Leak'));
    termsDef.resolve([
      {
        termId: 't-r18',
        category: 'qingxu',
        name: 'R18',
        status: 'active',
        mergedInto: null,
        note: null,
      },
    ]);
    reviewsDef.resolve([{ reviewId: 'mrev-r18' } as unknown as CraftMergeReview]);
    ledgersDef.resolve([{ materialId: 'mat-r18' } as unknown as CraftDistillLedger]);
    patchDef.resolve({ ok: true, card: makeCraftCard('card-shared', 'Stale R18 Patch') });
    reviewDef.resolve({ ok: true, card: makeCraftCard('card-shared', 'Stale R18 Review') });
    deleteDef.resolve({ ok: true });

    await Promise.all([pCards, pCard, pTerms, pReviews, pLedgers, pPatch, pReview, pDelete]);

    const s = store.getState();
    expect(s.craftCards).toEqual([]);
    expect(s.craftCardsLoaded).toBe(false);
    expect(s.craftCardDetail).toBe(freshCardB);
    expect(s.craftTerms).toEqual([]);
    expect(s.craftMergeReviews).toEqual([]);
    expect(s.craftDistillLedgers).toEqual([]);
    expect(craftBridge.craftCardList).not.toHaveBeenCalled();
  });
});

// ── 3. App.tsx visibility gating & project-switch reload on decon/craft/materials ──

describe('Round 28 (P1C24) — App.tsx visibility requires currentProject and reloads on project switch', () => {
  let deconListSpy: ReturnType<typeof vi.fn>;
  let craftCardListSpy: ReturnType<typeof vi.fn>;
  let craftTermListSpy: ReturnType<typeof vi.fn>;
  let craftMergeReviewListSpy: ReturnType<typeof vi.fn>;
  let craftDistillStatusSpy: ReturnType<typeof vi.fn>;
  let listMaterialsSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    deconListSpy = vi.fn(async () => []);
    craftCardListSpy = vi.fn(async () => []);
    craftTermListSpy = vi.fn(async () => []);
    craftMergeReviewListSpy = vi.fn(async () => []);
    craftDistillStatusSpy = vi.fn(async () => []);
    listMaterialsSpy = vi.fn(async () => []);

    vi.stubGlobal('closureDesktop', {
      settings: {
        loadUserPreferences: vi.fn(async () => ({})),
        saveUserPreferences: vi.fn(async () => undefined),
        listImportedFonts: vi.fn(async () => []),
      },
      model: {
        loadConfig: vi.fn(async () => null),
      },
      app: {
        getVersion: vi.fn(async () => '0.5.0'),
      },
      project: {
        unwatchProject: vi.fn(async () => undefined),
      },
      decon: {
        deconList: deconListSpy,
        onDeconProgress: () => () => {},
      },
      craft: {
        craftCardList: craftCardListSpy,
        craftTermList: craftTermListSpy,
        craftMergeReviewList: craftMergeReviewListSpy,
        craftDistillStatus: craftDistillStatusSpy,
        onCraftDistillProgress: () => () => {},
      },
      assets: {
        listMaterials: listMaterialsSpy,
        onMaterialChanged: () => () => {},
      },
    });

    useAppStore.setState({
      currentProject: null,
      activePage: 'decon',
      deconPageVisible: false,
      craftSurfacesVisible: false,
      materialsPageVisible: false,
      projectOpenEpoch: 1,
      deconJobsLoaded: false,
      craftCardsLoaded: false,
      materialsListLoadedFor: null,
    } as any);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ currentProject: null } as any);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps decon/craft/materials invisible when currentProject is null and force-reloads when switching A -> B while staying on decon or craft', async () => {
    render(createElement(App));

    // In Wave 3, decon/craft/materials visibility hooks moved out of eager App.tsx into lazy pages.
    // Verify the visibility state machine directly on the extracted stores across null -> A -> B -> C.
    expect(useDeconStore.getState().deconPageVisible).toBe(false);
    expect(deconListSpy).not.toHaveBeenCalled();
    // Open Project A while on 'decon'
    await act(async () => {
      useAppStore.setState({
        currentProject: { projectId: '00001', name: 'A', path: '/proj/A', type: 'novel' } as any,
      });
      useDeconStore.getState().onDeconPageVisibility(true);
    });
    await waitFor(() => {
      expect(useDeconStore.getState().deconPageVisible).toBe(true);
      expect(deconListSpy).toHaveBeenCalledTimes(1);
    });
    // Switch directly to Project B while STAYING on activePage === 'decon' -> must force-reload for B!
    await act(async () => {
      useDeconStore.getState().onDeconPageVisibility(false);
      useAppStore.setState({
        currentProject: { projectId: '00002', name: 'B', path: '/proj/B', type: 'novel' } as any,
      });
      useDeconStore.getState().onDeconPageVisibility(true);
    });
    await waitFor(() => {
      expect(useDeconStore.getState().deconPageVisible).toBe(true);
      expect(deconListSpy).toHaveBeenCalledTimes(2);
    });
    // Switch to 'craft' on Project B -> loads craft surfaces
    await act(async () => {
      useDeconStore.getState().onDeconPageVisibility(false);
      useAppStore.setState({ activePage: 'craft' } as any);
      useCraftStore.getState().onCraftSurfacesVisibility(true);
    });
    await waitFor(() => {
      expect(useCraftStore.getState().craftSurfacesVisible).toBe(true);
      expect(craftCardListSpy).toHaveBeenCalledTimes(1);
    });
    // Switch directly Project B -> Project C while STAYING on activePage === 'craft' -> must force-reload craft!
    await act(async () => {
      useCraftStore.getState().onCraftSurfacesVisibility(false);
      useAppStore.setState({
        currentProject: { projectId: '00003', name: 'C', path: '/proj/C', type: 'novel' } as any,
      });
      useCraftStore.getState().onCraftSurfacesVisibility(true);
    });
    await waitFor(() => {
      expect(useCraftStore.getState().craftSurfacesVisible).toBe(true);
      expect(craftCardListSpy).toHaveBeenCalledTimes(2);
    });
    // Switch to 'materials' on Project C -> loads materials
    listMaterialsSpy.mockClear();
    await act(async () => {
      useCraftStore.getState().onCraftSurfacesVisibility(false);
      useAppStore.setState({ activePage: 'materials' } as any);
      useMaterialsStore.setState({ materialsScope: 'project' });
      useMaterialsStore.getState().onMaterialsPageVisibility(true);
    });
    await waitFor(() => {
      expect(listMaterialsSpy).toHaveBeenCalledWith({ scope: 'project', projectId: '00003' });
    });
    // Switch directly Project C -> Project D while STAYING on activePage === 'materials' -> reloads for D!
    await act(async () => {
      useMaterialsStore.getState().onMaterialsPageVisibility(false);
      useAppStore.setState({
        currentProject: { projectId: '00004', name: 'D', path: '/proj/D', type: 'novel' } as any,
      });
      useMaterialsStore.getState().onMaterialsPageVisibility(true);
    });
    await waitFor(() => {
      expect(listMaterialsSpy).toHaveBeenCalledWith({ scope: 'project', projectId: '00004' });
    });
  });
});
// ── 4. worldStateSlice A->B->A & same-path reopen epoch/seq guards ───────────
type WorldTestState = WorldStateSlice & {
  currentProject: { projectId?: string; path: string } | null;
  activeSidebarPanel: SidebarPanel;
};

describe('Round 28 (P1C24) — worldStateSlice projectEpoch & per-action seq guards', () => {
  let worldSimBridge: Record<string, ReturnType<typeof vi.fn>>;
  let worldBridge: Record<string, ReturnType<typeof vi.fn>>;

  function createWorldStore(
    project: { projectId?: string; path: string } | null = { projectId: 'p-a', path: '/proj/A' },
  ): StoreApi<WorldTestState> {
    return createDomainStoreProxy<WorldTestState>(
      useWorldStateStore,
      ['currentProject', 'activeSidebarPanel'],
      {
        currentProject: project,
        activeSidebarPanel: 'world',
      },
    );
  }

  beforeEach(() => {
    worldSimBridge = {
      getDashboardState: vi.fn(async () => ({ ok: true, state: makeSimDashboard('reloaded') })),
      setAutonomyMode: vi.fn(),
      applyStarterPack: vi.fn(),
      runManualTick: vi.fn(),
      rollbackLastTick: vi.fn(),
      overrideItem: vi.fn(),
      promoteCharacterToActiveActor: vi.fn(),
    };
    worldBridge = {
      worldCustomTablesList: vi.fn(async () => ({ tables: [{ tableId: 'tbl-new' }], radar: null })),
      worldCustomTableDetail: vi.fn(async () => null),
      worldCustomTableUpsert: vi.fn(),
      worldCustomTableMutate: vi.fn(),
      worldCustomTableDelete: vi.fn(),
    };
    vi.stubGlobal('closureDesktop', {
      worldSimV2: worldSimBridge,
      world: worldBridge,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('prevents stale runManualTick across A -> B -> A reopen from overwriting new dashboard or clearing new worldSimTickRunning lock', async () => {
    const tickOldDef = deferred<WorldSimV2RunManualTickResult>();
    const tickNewDef = deferred<WorldSimV2RunManualTickResult>();
    worldSimBridge.runManualTick
      .mockReturnValueOnce(tickOldDef.promise)
      .mockReturnValueOnce(tickNewDef.promise);

    const store = createWorldStore({ projectId: 'p-a', path: '/proj/A' });
    // Epoch 1 (Project A): start manual tick
    const pOld = store.getState().runManualTick();
    expect(store.getState().worldSimTickRunning).toBe(true);
    // Switch A -> B
    runProjectResets();
    store.setState({ currentProject: { projectId: 'p-b', path: '/proj/B' } });
    // Switch B -> A (back to SAME path '/proj/A', now Epoch 3!)
    runProjectResets();
    const freshDashA = makeSimDashboard('fresh');
    store.setState({
      currentProject: { projectId: 'p-a', path: '/proj/A' },
      worldSimDashboard: freshDashA,
      worldSimDashboardProjectPath: '/proj/A',
    });
    // Start a new manual tick in reopened Project A
    const pNew = store.getState().runManualTick();
    expect(store.getState().worldSimTickRunning).toBe(true);
    // Stale Epoch 1 tick resolves late while back on '/proj/A'
    tickOldDef.resolve({
      ok: true,
      dashboard: makeSimDashboard('stale-epoch1'),
      blockedAuditLogs: [{ id: 'stale-log' } as never],
    } as unknown as WorldSimV2RunManualTickResult);
    await pOld;
    // Must NOT overwrite dashboard/blockedLogs/unread OR clear worldSimTickRunning!
    expect(store.getState().worldSimDashboard).toBe(freshDashA);
    expect(store.getState().worldSimLastBlockedLogs).toEqual([]);
    expect(store.getState().worldSimHasUnreadUpdates).toBe(false);
    expect(store.getState().worldSimTickRunning).toBe(true);
    expect(worldBridge.worldCustomTablesList).not.toHaveBeenCalled();
    // New Epoch 3 tick finishes cleanly and releases busy lock
    const newResultDash = makeSimDashboard('epoch3-done');
    tickNewDef.resolve({
      ok: true,
      dashboard: newResultDash,
      blockedAuditLogs: [],
    } as unknown as WorldSimV2RunManualTickResult);
    await pNew;
    expect(store.getState().worldSimDashboard).toBe(newResultDash);
    expect(store.getState().worldSimTickRunning).toBe(false);
  });

  it('prevents stale worldSim write actions (setAutonomyMode, applyStarterPack, rollbackLastTick, overrideUndercurrentItem, promoteActorToActive) across A -> B -> A reopen from overwriting state or clearing worldSimMutating', async () => {
    const autonomyDef = deferred<WorldSimV2SetAutonomyModeResult>();
    const starterDef = deferred<WorldSimV2ApplyStarterPackResult>();
    const rollbackDef = deferred<WorldSimV2RollbackLastTickResult>();
    const overrideDef = deferred<WorldSimV2OverrideItemResult>();
    const promoteDef = deferred<WorldSimV2PromoteCharacterResult>();
    const newAutonomyDef = deferred<WorldSimV2SetAutonomyModeResult>();

    worldSimBridge.setAutonomyMode
      .mockReturnValueOnce(autonomyDef.promise)
      .mockReturnValueOnce(newAutonomyDef.promise);
    worldSimBridge.applyStarterPack.mockReturnValueOnce(starterDef.promise);
    worldSimBridge.rollbackLastTick.mockReturnValueOnce(rollbackDef.promise);
    worldSimBridge.overrideItem.mockReturnValueOnce(overrideDef.promise);
    worldSimBridge.promoteCharacterToActiveActor.mockReturnValueOnce(promoteDef.promise);

    const store = createWorldStore({ projectId: 'p-a', path: '/proj/A' });

    const p1 = store.getState().setAutonomyMode('autonomous');
    const p2 = store.getState().applyStarterPack('pack-1');
    const p3 = store.getState().rollbackLastTick('tick-1');
    const p4 = store
      .getState()
      .overrideUndercurrentItem({ itemId: 'i1', action: 'dismiss' } as never);
    const p5 = store.getState().promoteActorToActive({ characterId: 'c1' } as never);
    // A -> B -> A reopen
    runProjectResets();
    store.setState({ currentProject: { projectId: 'p-b', path: '/proj/B' } });
    runProjectResets();
    const freshDashA = makeSimDashboard('fresh', 'guided');
    store.setState({
      currentProject: { projectId: 'p-a', path: '/proj/A' },
      worldSimDashboard: freshDashA,
      worldSimDashboardProjectPath: '/proj/A',
    });
    // Start a new mutation in reopened A so worldSimMutating is true
    const pNew = store.getState().setAutonomyMode('off');
    expect(store.getState().worldSimMutating).toBe(true);
    // Resolve all 5 stale Epoch 1 mutations
    autonomyDef.resolve({
      ok: true,
      configuredMode: 'autonomous',
      effectiveMode: 'autonomous',
    } as never);
    starterDef.resolve({ ok: true, dashboard: makeSimDashboard('stale-pack') } as never);
    rollbackDef.resolve({ ok: true, dashboard: makeSimDashboard('stale-rollback') } as never);
    overrideDef.resolve({ ok: true, dashboard: makeSimDashboard('stale-override') } as never);
    promoteDef.resolve({ ok: false, error: 'stale-promote-error' } as never);

    await Promise.all([p1, p2, p3, p4, p5]);
    expect(store.getState().worldSimDashboard).toBe(freshDashA);
    expect(store.getState().worldSimDashboardError).toBeNull();
    expect(store.getState().worldSimMutating).toBe(true);
    expect(worldSimBridge.getDashboardState).not.toHaveBeenCalled();
    // Finish new mutation cleanly
    newAutonomyDef.resolve({ ok: true, configuredMode: 'off', effectiveMode: 'off' } as never);
    await pNew;
    expect(store.getState().worldSimDashboard?.configuredAutonomyMode).toBe('off');
    expect(store.getState().worldSimMutating).toBe(false);
  });

  it('prevents stale custom table mutations (upsert, mutate, delete) across A -> B -> A reopen from overwriting state or clearing worldCustomTableMutating', async () => {
    const upsertDef = deferred<CustomWorldTableDetail>();
    const mutateDef = deferred<MutateCustomWorldTableResult>();
    const deleteDef = deferred<{ deleted: boolean }>();
    const newUpsertDef = deferred<CustomWorldTableDetail>();

    worldBridge.worldCustomTableUpsert
      .mockReturnValueOnce(upsertDef.promise)
      .mockReturnValueOnce(newUpsertDef.promise);
    worldBridge.worldCustomTableMutate.mockReturnValueOnce(mutateDef.promise);
    worldBridge.worldCustomTableDelete.mockReturnValueOnce(deleteDef.promise);

    const store = createWorldStore({ projectId: 'p-a', path: '/proj/A' });

    const pUpsert = store
      .getState()
      .upsertWorldCustomTable({ tableId: 'tbl-1' } as unknown as CustomWorldTableDef);
    const pMutate = store
      .getState()
      .mutateWorldCustomTable({ tableId: 'tbl-1', dryRun: true } as never);
    const pDelete = store.getState().deleteWorldCustomTable('tbl-1');
    // A -> B -> A reopen
    runProjectResets();
    store.setState({ currentProject: { projectId: 'p-b', path: '/proj/B' } });
    runProjectResets();
    const freshDetail = makeCustomTableDetail('tbl-fresh', 'Fresh Table');
    store.setState({
      currentProject: { projectId: 'p-a', path: '/proj/A' },
      selectedCustomTableId: 'tbl-fresh',
      worldCustomTableDetail: freshDetail,
      worldCustomTableDetailTableId: 'tbl-fresh',
    });
    // Start new upsert in reopened A
    const pNew = store
      .getState()
      .upsertWorldCustomTable({ tableId: 'tbl-new' } as unknown as CustomWorldTableDef);
    expect(store.getState().worldCustomTableMutating).toBe(true);
    // Resolve stale Epoch 1 custom table writes
    upsertDef.resolve(makeCustomTableDetail('tbl-stale', 'Stale Table'));
    mutateDef.resolve({
      committed: false,
      dryRun: true,
    } as unknown as MutateCustomWorldTableResult);
    deleteDef.resolve({ deleted: true });

    await Promise.all([pUpsert, pMutate, pDelete]);
    expect(store.getState().selectedCustomTableId).toBe('tbl-fresh');
    expect(store.getState().worldCustomTableDetail).toBe(freshDetail);
    expect(store.getState().worldCustomTableDryRunResult).toBeNull();
    expect(store.getState().worldCustomTableMutating).toBe(true);
    expect(worldBridge.worldCustomTablesList).not.toHaveBeenCalled();

    const newDetail = makeCustomTableDetail('tbl-new', 'New Table');
    newUpsertDef.resolve(newDetail);
    await pNew;
    expect(store.getState().selectedCustomTableId).toBe('tbl-new');
    expect(store.getState().worldCustomTableMutating).toBe(false);
  });

  it('keeps worldSimMutating and worldCustomTableMutating true until all overlapping same-epoch mutations finish (out-of-order completion)', async () => {
    const slowAutonomyDef = deferred<WorldSimV2SetAutonomyModeResult>();
    const fastOverrideDef = deferred<WorldSimV2OverrideItemResult>();
    const slowUpsertDef = deferred<CustomWorldTableDetail>();
    const fastMutateDef = deferred<MutateCustomWorldTableResult>();

    worldSimBridge.setAutonomyMode.mockReturnValueOnce(slowAutonomyDef.promise);
    worldSimBridge.overrideItem.mockReturnValueOnce(fastOverrideDef.promise);
    worldBridge.worldCustomTableUpsert.mockReturnValueOnce(slowUpsertDef.promise);
    worldBridge.worldCustomTableMutate.mockReturnValueOnce(fastMutateDef.promise);

    const store = createWorldStore({ projectId: 'p-a', path: '/proj/A' });
    // Start slow mutation #1, then fast mutation #2 in the SAME epoch
    const pSlowSim = store.getState().setAutonomyMode('autonomous');
    const pFastSim = store
      .getState()
      .overrideUndercurrentItem({ itemId: 'i1', action: 'dismiss' } as never);
    expect(store.getState().worldSimMutating).toBe(true);
    // Mutation #2 finishes FIRST -> busy lock MUST remain true because #1 is still in flight
    fastOverrideDef.resolve({ ok: true, dashboard: makeSimDashboard('override-done') } as never);
    await pFastSim;
    expect(store.getState().worldSimMutating).toBe(true);
    // Mutation #1 finishes SECOND -> ref count drops to 0 -> busy lock clears cleanly
    slowAutonomyDef.resolve({
      ok: true,
      configuredMode: 'autonomous',
      effectiveMode: 'autonomous',
    } as never);
    await pSlowSim;
    expect(store.getState().worldSimMutating).toBe(false);
    // Same out-of-order completion check for custom table mutations
    const pSlowTable = store
      .getState()
      .upsertWorldCustomTable({ tableId: 'tbl-new' } as unknown as CustomWorldTableDef);
    const pFastTable = store
      .getState()
      .mutateWorldCustomTable({ tableId: 'tbl-new', dryRun: true } as never);
    expect(store.getState().worldCustomTableMutating).toBe(true);

    fastMutateDef.resolve({
      committed: false,
      dryRun: true,
    } as unknown as MutateCustomWorldTableResult);
    await pFastTable;
    expect(store.getState().worldCustomTableMutating).toBe(true);

    slowUpsertDef.resolve(makeCustomTableDetail('tbl-new', 'New Table'));
    await pSlowTable;
    expect(store.getState().worldCustomTableMutating).toBe(false);
  });
});
