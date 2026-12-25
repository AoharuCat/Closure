import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useKbIndexStore,
  type KbIndexState as KbIndexSlice,
} from '../src/shared/store/kbIndexStore';
import { createDomainStoreProxy } from './helpers/domainStoreProxy';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useToastStore } from '../src/shared/store/toastStore';
import type {
  IndexStatus,
  StoryRebuildResult,
  CraftRebuildResult,
} from '@closure/shared-contracts';

type TestState = KbIndexSlice & {
  currentProject: { projectId?: string; path?: string } | null;
  resolvedLocale: string;
};

const useTestStore = createDomainStoreProxy<TestState>(
  useKbIndexStore,
  ['currentProject', 'resolvedLocale'],
  { currentProject: null, resolvedLocale: 'en-US' },
);

const SAMPLE_STATUS: IndexStatus = {
  embeddingConfiguredModelId: 'embed-m',
  craft: { count: 7, pending: 1, model: 'craft-m', degraded: false },
  story: {
    projectId: '00001',
    projectAssets: 3,
    assetCards: 4,
    settingMd: 2,
    chapterChunks: 5,
    chapterSummaries: 2,
    pending: 2,
    model: 'embed-m',
    degraded: false,
  },
};

describe('kbIndexSlice', () => {
  beforeEach(() => {
    useTestStore.setState({
      currentProject: { projectId: '00001' },
      resolvedLocale: 'en-US',
      indexStatus: null,
      indexLoading: false,
      indexRebuilding: null,
    });
    useToastStore.setState({ toasts: [] });
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = {
      chapter: { getIndexStatus: vi.fn(async () => SAMPLE_STATUS), rebuildStoryIndex: vi.fn() },
      craft: { rebuildCraftKb: vi.fn() },
    };
  });

  it('fetchIndexStatus stores the status snapshot', async () => {
    await useTestStore.getState().fetchIndexStatus();
    expect(useTestStore.getState().indexStatus).toEqual(SAMPLE_STATUS);
    expect((window as any).closureDesktop.chapter.getIndexStatus).toHaveBeenCalledWith({
      projectId: '00001',
    });
  });

  it('fetchIndexStatus passes undefined projectId when no project is open', async () => {
    useTestStore.setState({ currentProject: null });
    await useTestStore.getState().fetchIndexStatus();
    expect((window as any).closureDesktop.chapter.getIndexStatus).toHaveBeenCalledWith({
      projectId: undefined,
    });
  });

  it('rebuildStoryIndex surfaces a success toast + refreshes status', async () => {
    const result: StoryRebuildResult = { ok: true, reindexed: 9, dimChanged: false, newDim: null };
    (window as any).closureDesktop.chapter.rebuildStoryIndex = vi.fn(async () => result);
    await useTestStore.getState().rebuildStoryIndex();
    expect((window as any).closureDesktop.chapter.rebuildStoryIndex).toHaveBeenCalledWith({
      projectId: '00001',
    });
    expect(useTestStore.getState().indexRebuilding).toBeNull();
    expect(useToastStore.getState().toasts[0].level).toBe('success');
  });

  it('rebuildStoryIndex surfaces an error toast on no-embedding-model', async () => {
    const result: StoryRebuildResult = { ok: false, error: 'no-embedding-model' };
    (window as any).closureDesktop.chapter.rebuildStoryIndex = vi.fn(async () => result);
    await useTestStore.getState().rebuildStoryIndex();
    expect(useToastStore.getState().toasts[0].level).toBe('error');
  });

  it('rebuildStoryIndex bails with an error toast when no project is open', async () => {
    useTestStore.setState({ currentProject: null });
    await useTestStore.getState().rebuildStoryIndex();
    expect((window as any).closureDesktop.chapter.rebuildStoryIndex).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts[0].level).toBe('error');
  });

  it('rebuildCraftIndex surfaces a success toast + calls the orphan craft IPC', async () => {
    const result: CraftRebuildResult = { ok: true, reindexed: 7, dimChanged: false, newDim: null };
    (window as any).closureDesktop.craft.rebuildCraftKb = vi.fn(async () => result);
    await useTestStore.getState().rebuildCraftIndex();
    expect((window as any).closureDesktop.craft.rebuildCraftKb).toHaveBeenCalled();
    expect(useToastStore.getState().toasts[0].level).toBe('success');
  });

  it('rebuildCraftIndex shows neutral info toast (not 0-count success) when non-blocking rebuild activates sweepInflight', async () => {
    const result: CraftRebuildResult = { ok: true, reindexed: 0, dimChanged: false, newDim: 768 };
    (window as any).closureDesktop.craft.rebuildCraftKb = vi.fn(async () => result);
    (window as any).closureDesktop.chapter.getIndexStatus = vi.fn(async () => ({
      ...SAMPLE_STATUS,
      sweepInflight: true,
    }));
    await useTestStore.getState().rebuildCraftIndex();
    expect(useTestStore.getState().indexStatus?.sweepInflight).toBe(true);
    expect(useTestStore.getState().indexRebuilding).toBeNull();
    expect(useToastStore.getState().toasts[0].level).toBe('info');
  });

  it('registerProjectReset clears index state on project switch', () => {
    useTestStore.setState({
      indexStatus: SAMPLE_STATUS,
      indexLoading: true,
      indexRebuilding: 'story',
    });
    runProjectResets();
    expect(useTestStore.getState().indexStatus).toBeNull();
    expect(useTestStore.getState().indexLoading).toBe(false);
    expect(useTestStore.getState().indexRebuilding).toBeNull();
  });
});

function delayed<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('KB project lifetime isolation', () => {
  beforeEach(() => {
    runProjectResets();
    useToastStore.setState({ toasts: [] });
    useTestStore.setState({ currentProject: { projectId: 'a', path: 'C:/works/A' } });
    Object.assign(window, {
      closureDesktop: {
        chapter: { getIndexStatus: vi.fn(async () => SAMPLE_STATUS), rebuildStoryIndex: vi.fn() },
        craft: { rebuildCraftKb: vi.fn() },
      },
    });
  });
  it('drops a stale read including its finally after project switch', async () => {
    const old = delayed<IndexStatus>();
    const fresh = delayed<IndexStatus>();
    vi.mocked(window.closureDesktop.chapter.getIndexStatus)
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(fresh.promise);
    const a = useTestStore.getState().fetchIndexStatus();
    useTestStore.setState({ currentProject: { projectId: 'b', path: 'C:/works/B' } });
    runProjectResets();
    const b = useTestStore.getState().fetchIndexStatus();
    old.resolve(SAMPLE_STATUS);
    await a;
    expect(useTestStore.getState().indexStatus).toBeNull();
    expect(useTestStore.getState().indexLoading).toBe(true);
    fresh.resolve({ ...SAMPLE_STATUS, story: { ...SAMPLE_STATUS.story, projectId: 'b' } });
    await b;
    expect(useTestStore.getState().indexStatus?.story.projectId).toBe('b');
  });
  it('rejects old A results after A to B to A and does not toast old failures', async () => {
    const old = delayed<IndexStatus>();
    vi.mocked(window.closureDesktop.chapter.getIndexStatus).mockReturnValueOnce(old.promise);
    const a = useTestStore.getState().fetchIndexStatus();
    useTestStore.setState({ currentProject: { projectId: 'b', path: 'C:/works/B' } });
    runProjectResets();
    useTestStore.setState({ currentProject: { projectId: 'a', path: 'C:/works/A' } });
    runProjectResets();
    old.reject(new Error('old-project-failed'));
    await a;
    expect(useTestStore.getState().indexStatus).toBeNull();
    expect(useToastStore.getState().toasts).toEqual([]);
  });
  it('accepts rename objects and equivalent Windows project paths', async () => {
    const old = delayed<IndexStatus>();
    vi.mocked(window.closureDesktop.chapter.getIndexStatus).mockReturnValueOnce(old.promise);
    const a = useTestStore.getState().fetchIndexStatus();
    useTestStore.setState({ currentProject: { projectId: 'a', path: 'c:/works/a/' } });
    old.resolve(SAMPLE_STATUS);
    await a;
    expect(useTestStore.getState().indexStatus).toEqual(SAMPLE_STATUS);
  });
  it.each(['craft', 'story'] as const)(
    'stale %s rebuild cannot refresh or clear a new project rebuild',
    async (kind) => {
      const old = delayed<CraftRebuildResult>();
      const fresh = delayed<StoryRebuildResult>();
      vi.mocked(window.closureDesktop.craft.rebuildCraftKb).mockReturnValue(old.promise);
      vi.mocked(window.closureDesktop.chapter.rebuildStoryIndex)
        .mockReturnValueOnce(kind === 'story' ? old.promise : fresh.promise)
        .mockReturnValueOnce(fresh.promise);
      const a =
        kind === 'craft'
          ? useTestStore.getState().rebuildCraftIndex()
          : useTestStore.getState().rebuildStoryIndex();
      useTestStore.setState({ currentProject: { projectId: 'b', path: 'C:/works/B' } });
      runProjectResets();
      const b = useTestStore.getState().rebuildStoryIndex();
      old.resolve({ ok: true, reindexed: 99, dimChanged: false, newDim: null });
      await a;
      expect(useTestStore.getState().indexRebuilding).toBe('story');
      expect(window.closureDesktop.chapter.getIndexStatus).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toEqual([]);
      fresh.resolve({ ok: false, error: 'no-embedding-model' });
      await b;
    },
  );
  it('latest refresh wins when same-project reads complete out of order', async () => {
    const old = delayed<IndexStatus>();
    vi.mocked(window.closureDesktop.chapter.getIndexStatus).mockReturnValueOnce(old.promise);
    const a = useTestStore.getState().fetchIndexStatus();
    await useTestStore.getState().fetchIndexStatus();
    old.resolve({ ...SAMPLE_STATUS, craft: { ...SAMPLE_STATUS.craft, count: 999 } });
    await a;
    expect(useTestStore.getState().indexStatus?.craft.count).toBe(7);
  });
});

// Regression: a typed publication verification gap is a neutral pending outcome,
// not a successful whole-source rebuild or a database/model failure.
describe('story rebuild verification result', () => {
  beforeEach(() => {
    runProjectResets();
    useToastStore.setState({ toasts: [] });
    useTestStore.setState({
      currentProject: { projectId: '00001', path: 'C:/works/A' },
      resolvedLocale: 'en-US',
      indexError: null,
    });
    Object.assign(window, {
      closureDesktop: {
        chapter: { getIndexStatus: vi.fn(async () => SAMPLE_STATUS), rebuildStoryIndex: vi.fn() },
        craft: { rebuildCraftKb: vi.fn() },
      },
    });
  });
  it.each([
    {
      locale: 'en-US',
      message:
        'Index verification is pending. Check the current index status; rebuild completion is not yet confirmed.',
    },
    { locale: 'zh-CN', message: '索引状态待确认。请查看当前索引状态，目前尚不能确认重建完成。' },
  ])(
    'verification pending is neutral and refreshes observed status ($locale)',
    async ({ locale, message }) => {
      const result: StoryRebuildResult = { ok: false, error: 'verification-pending' };
      vi.mocked(window.closureDesktop.chapter.rebuildStoryIndex).mockResolvedValue(result);
      const observed = {
        ...SAMPLE_STATUS,
        story: {
          ...SAMPLE_STATUS.story,
          pending: 4,
          model: 'original-model',
          storedModels: ['original-model'],
          degraded: true,
        },
      };
      vi.mocked(window.closureDesktop.chapter.getIndexStatus).mockResolvedValue(observed);
      useTestStore.setState({ resolvedLocale: locale });
      await useTestStore.getState().rebuildStoryIndex();
      expect(window.closureDesktop.chapter.getIndexStatus).toHaveBeenCalledExactlyOnceWith({
        projectId: '00001',
      });
      expect(useTestStore.getState().indexStatus).toEqual(observed);
      expect(useTestStore.getState().indexRebuilding).toBeNull();
      expect(useTestStore.getState().indexError).toBeNull();
      expect(
        useToastStore.getState().toasts.map(({ level, message }) => ({ level, message })),
      ).toEqual([{ level: 'info', message }]);
    },
  );
  it('verification pending keeps the index unknown until the actual refresh resolves', async () => {
    const result: StoryRebuildResult = { ok: false, error: 'verification-pending' };
    const refresh = delayed<IndexStatus>();
    vi.mocked(window.closureDesktop.chapter.rebuildStoryIndex).mockResolvedValue(result);
    vi.mocked(window.closureDesktop.chapter.getIndexStatus).mockReturnValue(refresh.promise);
    const rebuilding = useTestStore.getState().rebuildStoryIndex();
    await vi.waitFor(() => expect(useTestStore.getState().indexLoading).toBe(true));
    expect(window.closureDesktop.chapter.getIndexStatus).toHaveBeenCalledExactlyOnceWith({
      projectId: '00001',
    });
    expect(useTestStore.getState().indexStatus).toBeNull();
    expect(useTestStore.getState().indexError).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0].level).toBe('info');
    refresh.resolve(SAMPLE_STATUS);
    await rebuilding;
    expect(useTestStore.getState().indexStatus).toEqual(SAMPLE_STATUS);
    expect(useTestStore.getState().indexLoading).toBe(false);
    expect(useTestStore.getState().indexRebuilding).toBeNull();
    expect(useToastStore.getState().toasts.map(({ level }) => level)).toEqual(['info']);
  });
  it('actual rebuild operation failure remains an error and refreshes the observed index', async () => {
    const result: StoryRebuildResult = { ok: false, error: 'operation-failed' };
    vi.mocked(window.closureDesktop.chapter.rebuildStoryIndex).mockResolvedValue(result);
    await useTestStore.getState().rebuildStoryIndex();
    expect(window.closureDesktop.chapter.getIndexStatus).toHaveBeenCalledOnce();
    expect(useTestStore.getState().indexStatus).toEqual(SAMPLE_STATUS);
    expect(
      useToastStore.getState().toasts.map(({ level, message }) => ({ level, message })),
    ).toEqual([
      { level: 'error', message: 'Rebuild encountered an error. Check the logs for details.' },
    ]);
  });
  it('stale verification pending cannot notify, refresh or finish the next project rebuild', async () => {
    const old = delayed<StoryRebuildResult>();
    const fresh = delayed<StoryRebuildResult>();
    vi.mocked(window.closureDesktop.chapter.rebuildStoryIndex)
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(fresh.promise);
    const a = useTestStore.getState().rebuildStoryIndex();
    useTestStore.setState({ currentProject: { projectId: 'b', path: 'C:/works/B' } });
    runProjectResets();
    const b = useTestStore.getState().rebuildStoryIndex();
    old.resolve({ ok: false, error: 'verification-pending' });
    await a;
    expect(useTestStore.getState().indexRebuilding).toBe('story');
    expect(window.closureDesktop.chapter.getIndexStatus).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toEqual([]);
    vi.mocked(window.closureDesktop.chapter.getIndexStatus).mockResolvedValue({
      ...SAMPLE_STATUS,
      story: { ...SAMPLE_STATUS.story, projectId: 'b' },
    });
    fresh.resolve({ ok: false, error: 'verification-pending' });
    await b;
    expect(window.closureDesktop.chapter.getIndexStatus).toHaveBeenCalledExactlyOnceWith({
      projectId: 'b',
    });
    expect(useTestStore.getState().indexRebuilding).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useTestStore.getState().indexStatus?.story.projectId).toBe('b');
    expect(useToastStore.getState().toasts[0].level).toBe('info');
  });
});
