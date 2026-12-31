// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getProjectResetEpoch,
  registerDomainStoreReset,
  runProjectResets,
  type ProjectResetContext,
} from '../src/shared/store/resetRegistry';
import {
  getActiveDeepInquiryCount,
  getSourceUpdatesMode,
  hasActiveDeconJob,
  hasActiveSourceUpdate,
  isSourceUpdatesOpen,
  resetDomainActiveRuns,
  setActiveDeepInquiryCount,
  setActiveSourceUpdateCount,
  setHasActiveDeconJob,
} from '../src/shared/store/domainActiveRunRegistry';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeepInquiryStore } from '../src/shared/store/deepInquiryStore';
import { useVisualStudioStore } from '../src/shared/store/visualStudioStore';
import { useWorldStateStore } from '../src/shared/store/worldStateStore';
import { useSourceUpdatesStore } from '../src/shared/store/sourceUpdatesStore';
import { useDeconStore } from '../src/shared/store/deconStore';
import { useCraftStore } from '../src/shared/store/craftStore';
import { useLintStore } from '../src/shared/store/lintStore';
import { useMaterialsStore } from '../src/shared/store/materialsStore';
import { useAtlasEcosystemStore } from '../src/shared/store/atlasEcosystemStore';
import { useOutlineViewStore } from '../src/shared/store/outlineViewStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { useSettingStore } from '../src/shared/store/settingStore';
import { useKbIndexStore } from '../src/shared/store/kbIndexStore';
import { useTasksStore } from '../src/shared/store/tasksStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { useLocalEmbeddingStore } from '../src/shared/store/localEmbeddingStore';
import { useRerankerResourceStore } from '../src/shared/store/rerankerResourceStore';

function seedAllProjectDomainStores() {
  useDeepInquiryStore.setState({ diCurrentRunId: 'run-a', diRunsError: 'err-a' });
  useVisualStudioStore.setState({
    visualStudioProjectId: 'proj-a',
    visualSelectedAssetId: 'img-a',
  });
  useWorldStateStore.setState({ worldOverviewProjectId: 'proj-a', worldCustomTableAsOfT: 9 });
  useSourceUpdatesStore.setState({ sourceUpdatesMode: 'batch', sourceUpdatesSelected: ['ch-1'] });
  useDeconStore.setState({ deconSelectedJobId: 'job-a', deconWizardOpen: true });
  useCraftStore.setState({ craftMaterialFilter: 'mat-a', craftActiveReviewId: 'rev-a' });
  useLintStore.setState({ lintSelectedChapterIds: ['ch-1'], lintConfirmOpen: true });
  useMaterialsStore.setState({ materialsListLoadedFor: 'project:proj-a', materialDetailId: 'm-a' });
  useAtlasEcosystemStore.setState({ atlasSnapshotProjectPath: '/a', atlasSnapshotError: 'err' });
  useOutlineViewStore.setState({
    outlineViewHydratedPath: '/a',
    outlineJumpTarget: { section: 'phase', phaseId: 'p1' },
  });
  useStructureStore.setState({ selectedNodeId: 'node-a', highlightNodeIds: ['n1'] });
  useSettingStore.setState({ settingViewHydratedPath: '/a', settingDetailOpenPending: true });
  useKbIndexStore.setState({ indexError: 'err-a', indexRebuilding: 'story' });
  useTasksStore.setState({
    currentTask: {
      request: {
        projectId: 'proj-a',
        targetId: 't1',
        assetIds: [],
        type: 'outline.rewrite',
        name: 'x',
        description: 'x',
        input: 'x',
      },
      result: null,
    },
  });
  useChapterReviewStore.setState({
    reviewPresentationUnavailableBySession: {
      'sess-orphan': { projectPath: '/books/A', runId: 'run-a', observedRun: undefined },
    },
    pausedReviewBySession: {
      'sess-orphan': {
        type: 'chapter_review',
        stage: 'draft',
        resumeOptions: ['continue', 'redo', 'abort'],
      },
    },
  });
  setActiveDeepInquiryCount(2);
  setHasActiveDeconJob(true);
  setActiveSourceUpdateCount(1);
}

function expectAllProjectDomainStoresCleared() {
  expect(useDeepInquiryStore.getState().diCurrentRunId).toBeNull();
  expect(useDeepInquiryStore.getState().diRunsError).toBeNull();
  expect(useVisualStudioStore.getState().visualStudioProjectId).toBeNull();
  expect(useVisualStudioStore.getState().visualSelectedAssetId).toBeNull();
  expect(useWorldStateStore.getState().worldOverviewProjectId).toBeNull();
  expect(useWorldStateStore.getState().worldCustomTableAsOfT).toBeNull();
  expect(useSourceUpdatesStore.getState().sourceUpdatesMode).toBe('closed');
  expect(useSourceUpdatesStore.getState().sourceUpdatesSelected).toEqual([]);
  expect(useDeconStore.getState().deconSelectedJobId).toBeNull();
  expect(useDeconStore.getState().deconWizardOpen).toBe(false);
  expect(useCraftStore.getState().craftMaterialFilter).toBeNull();
  expect(useCraftStore.getState().craftActiveReviewId).toBeNull();
  expect(useLintStore.getState().lintSelectedChapterIds).toEqual([]);
  expect(useLintStore.getState().lintConfirmOpen).toBe(false);
  expect(useMaterialsStore.getState().materialsListLoadedFor).toBeNull();
  expect(useMaterialsStore.getState().materialDetailId).toBeNull();
  expect(useAtlasEcosystemStore.getState().atlasSnapshotProjectPath).toBeNull();
  expect(useOutlineViewStore.getState().outlineViewHydratedPath).toBeNull();
  expect(useOutlineViewStore.getState().outlineJumpTarget).toBeNull();
  expect(useStructureStore.getState().selectedNodeId).toBeNull();
  expect(useStructureStore.getState().highlightNodeIds).toEqual([]);
  expect(useSettingStore.getState().settingViewHydratedPath).toBeNull();
  expect(useSettingStore.getState().settingDetailOpenPending).toBe(false);
  expect(useKbIndexStore.getState().indexError).toBeNull();
  expect(useKbIndexStore.getState().indexRebuilding).toBeNull();
  expect(useTasksStore.getState().currentTask).toBeNull();
  expect(useChapterReviewStore.getState().reviewPresentationUnavailableBySession).toEqual({});
  expect(useChapterReviewStore.getState().pausedReviewBySession).toEqual({});
  expect(getActiveDeepInquiryCount()).toBe(0);
  expect(hasActiveDeconJob()).toBe(false);
  expect(hasActiveSourceUpdate()).toBe(false);
  expect(getSourceUpdatesMode()).toBe('closed');
  expect(isSourceUpdatesOpen()).toBe(false);
}

describe('Wave 3 domain store reset & anti-cross-project-bleed invariants', () => {
  beforeEach(() => {
    resetDomainActiveRuns();
    useAppStore.setState({ currentProject: null, projectOpenEpoch: 0 });
  });

  const boundaries: Array<{
    label: string;
    ctx: Omit<ProjectResetContext, 'resetEpoch'>;
  }> = [
    {
      label: 'switch (Project A -> Project B)',
      ctx: {
        reason: 'switch',
        previousProjectPath: '/books/A',
        nextProjectPath: '/books/B',
        previousIsSandbox: false,
        nextIsSandbox: false,
        openEpoch: 2,
      },
    },
    {
      label: 'close (Project A -> shelf null)',
      ctx: {
        reason: 'close',
        previousProjectPath: '/books/A',
        nextProjectPath: null,
        previousIsSandbox: false,
        nextIsSandbox: false,
        openEpoch: 3,
      },
    },
    {
      label: 'reopen (same-path Git checkout worktree refresh)',
      ctx: {
        reason: 'reopen',
        previousProjectPath: '/books/A',
        nextProjectPath: '/books/A',
        previousIsSandbox: false,
        nextIsSandbox: false,
        openEpoch: 4,
      },
    },
    {
      label: 'sandbox-enter (Project A -> 00000 showcase)',
      ctx: {
        reason: 'sandbox-enter',
        previousProjectPath: '/books/A',
        nextProjectPath: '/sandbox/00000',
        previousIsSandbox: false,
        nextIsSandbox: true,
        openEpoch: 5,
      },
    },
    {
      label: 'sandbox-exit (00000 showcase -> Project B)',
      ctx: {
        reason: 'sandbox-exit',
        previousProjectPath: '/sandbox/00000',
        nextProjectPath: '/books/B',
        previousIsSandbox: true,
        nextIsSandbox: false,
        openEpoch: 6,
      },
    },
  ];

  it.each(boundaries)('clears all 15 project-scoped domain stores on $label', ({ ctx }) => {
    const received: ProjectResetContext[] = [];
    const unsub = registerDomainStoreReset('test-spy', (c) => received.push(c));
    try {
      // Machine-scoped global resources must survive project reset untouched.
      useLocalEmbeddingStore.setState({ localEmbeddingError: 'machine-scoped' });
      useRerankerResourceStore.setState({ rerankerResourceError: 'machine-scoped' });

      seedAllProjectDomainStores();
      const beforeEpoch = getProjectResetEpoch();
      runProjectResets(ctx);

      expect(getProjectResetEpoch()).toBe(beforeEpoch + 1);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ ...ctx, resetEpoch: beforeEpoch + 1 });
      expectAllProjectDomainStoresCleared();
      expect(useLocalEmbeddingStore.getState().localEmbeddingError).toBe('machine-scoped');
      expect(useRerankerResourceStore.getState().rerankerResourceError).toBe('machine-scoped');
    } finally {
      unsub();
      useLocalEmbeddingStore.setState({ localEmbeddingError: null });
      useRerankerResourceStore.setState({ rerankerResourceError: null });
    }
  });

  it('drops stale in-flight IPC responses after project switch/reopen epoch bump', async () => {
    let resolveLate!: (val: unknown) => void;
    const prevDesktop = (globalThis as { window?: { closureDesktop?: unknown } }).window
      ?.closureDesktop;
    const stubDesktop = {
      chapter: {
        getIndexStatus: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveLate = resolve;
            }),
        ),
      },
    };
    if (typeof window !== 'undefined') {
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = stubDesktop;
    }

    try {
      useAppStore.setState({
        currentProject: {
          projectId: 'proj-a',
          name: 'A',
          path: '/books/A',
          createdAt: '',
          updatedAt: '',
        } as never,
        projectOpenEpoch: 1,
      });

      const inflight = useKbIndexStore.getState().fetchIndexStatus();
      // Simulate switching to Project B while Project A's IPC is still in flight.
      useAppStore.setState({
        currentProject: {
          projectId: 'proj-b',
          name: 'B',
          path: '/books/B',
          createdAt: '',
          updatedAt: '',
        } as never,
        projectOpenEpoch: 2,
      });
      runProjectResets({
        reason: 'switch',
        previousProjectPath: '/books/A',
        nextProjectPath: '/books/B',
        openEpoch: 2,
      });

      resolveLate({
        craft: { indexed: 99, pending: 0, total: 99 },
        story: { indexed: 99, pending: 0, total: 99 },
        sweepInflight: false,
      });
      await inflight;

      expect(useKbIndexStore.getState().indexStatus).toBeNull();
    } finally {
      if (typeof window !== 'undefined') {
        (window as unknown as { closureDesktop?: unknown }).closureDesktop = prevDesktop;
      }
    }
  });

  it('registerDomainStoreReset is idempotent per domainId (HMR / StrictMode safe)', () => {
    const calls: string[] = [];
    const unsub1 = registerDomainStoreReset('dup-domain', () => calls.push('first'));
    const unsub2 = registerDomainStoreReset('dup-domain', () => calls.push('second'));
    try {
      runProjectResets({ reason: 'switch' });
      expect(calls).toEqual(['second']);
    } finally {
      unsub1();
      unsub2();
    }
  });
});
