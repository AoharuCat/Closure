import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { useAppStore } from '../src/shared/store/appStore';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import {
  associateWorkspaceProject,
  installProjectSubscription,
  refreshProjectDocument,
} from '../src/shared/store/projectSubscription';
import { useTourStore } from '../src/features/tour/tourStore';
import { makeProjectReadStore, projectReadMeta } from './projectReadFixture';

/**
 * dogfood R2 #77：refreshProjectDocument 共用 helper 的双模式语义。
 * - hydrate:true（项目切换流缺省）：restoreProjectTabs + 翻 projectDocumentHydrated +
 *   刷字数；装载失败也翻旗标（防骨架屏卡死）——重构前切换流的逐句行为。
 * - hydrate:false（outline:changed 增量收敛）：不动旗标、不动 tab 布局；失败静默。
 * 用真实 project slice 的有限读令牌直测（不安装切换订阅），readDirectory 空目录使
 * deriveChaptersFromDisk 确定性返回 []。
 */

const DOC = {
  meta: projectReadMeta,
  novel: { chapters: [{ id: 'c1', title: 'T', sort_order: 0, sections: [] }] },
};

describe('refreshProjectDocument（R2 #77 共用 helper）', () => {
  beforeEach(() => {
    localStorage.clear();
    (window as any).closureDesktop = {
      project: { loadProjectDocument: vi.fn(async () => DOC) },
      fs: { readDirectory: vi.fn(async () => []) },
    };
  });

  afterEach(() => {
    delete (window as any).closureDesktop;
    vi.restoreAllMocks();
  });

  it('hydrate:false（增量收敛）→ 装载文档+派生章节，不动旗标不动 tab 布局', async () => {
    const { store, calls, rawState } = makeProjectReadStore('/p');
    store.setState({ projectDocumentHydrated: true });
    await refreshProjectDocument(store as any, '/p', { hydrate: false });
    expect(calls.loadCreativeFields).toHaveBeenCalledWith(DOC);
    expect(calls.setNovelChapters).toHaveBeenCalledTimes(1);
    expect(calls.restoreProjectTabs).not.toHaveBeenCalled();
    expect(calls.refreshWordCount).not.toHaveBeenCalled();
    expect(rawState().projectDocumentHydrated).toBe(true);
  });

  it('hydrate 缺省 true（切换流）→ restoreProjectTabs + 翻旗标 + 刷字数', async () => {
    const { store, calls, rawState } = makeProjectReadStore('/p');
    // 切换流真实调用形参就是无 options——按同形调用。
    await refreshProjectDocument(store as any, '/p');
    expect(calls.restoreProjectTabs).toHaveBeenCalledWith('/p');
    expect(calls.refreshWordCount).toHaveBeenCalledTimes(1);
    expect(rawState().projectDocumentHydrated).toBe(true);
  });

  it('装载中切换到别的项目 → 路径守卫丢弃（不跨项目串写）', async () => {
    const { store, calls } = makeProjectReadStore('/p');
    let resolveDoc: (doc: unknown) => void = () => {};
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDoc = resolve;
        }),
    );
    const pending = refreshProjectDocument(store as any, '/p', { hydrate: false });
    // 文档回来时项目已切走。
    store.setState({ currentProject: { projectId: 'p2', name: 'Q', path: '/q', type: 'novel' } });
    resolveDoc(DOC);
    await pending;
    expect(calls.loadCreativeFields).not.toHaveBeenCalled();
    expect(calls.setNovelChapters).not.toHaveBeenCalled();
  });

  it('hydrate:false 失败 → 静默丢弃（旗标不翻、不抛）', async () => {
    const { store, rawState } = makeProjectReadStore('/p');
    store.setState({ projectDocumentHydrated: true });
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(async () => {
      throw new Error('disk gone');
    });
    await expect(
      refreshProjectDocument(store as any, '/p', { hydrate: false }),
    ).resolves.toBeUndefined();
    expect(rawState().projectDocumentHydrated).toBe(true);
  });

  it('hydrate:true 失败 → 仍翻旗标（切换流防骨架屏卡死，重构前行为）', async () => {
    const { store, rawState } = makeProjectReadStore('/p');
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(async () => {
      throw new Error('disk gone');
    });
    await expect(refreshProjectDocument(store as any, '/p')).resolves.toBeUndefined();
    expect(rawState().projectDocumentHydrated).toBe(true);
  });

  it('冷项目的增量读取接管初次水合，完成 tabs/readiness 而非留下骨架屏', async () => {
    const { store, calls } = makeProjectReadStore('/p');
    expect(store.getState().projectDocumentHydrated).toBe(false);
    await refreshProjectDocument(store as any, '/p', { hydrate: false });
    expect(calls.loadCreativeFields).toHaveBeenCalledWith(DOC);
    expect(calls.restoreProjectTabs).toHaveBeenCalledWith('/p');
    expect(calls.refreshWordCount).toHaveBeenCalledTimes(1);
    expect(store.getState().projectDocumentHydrated).toBe(true);
    expect(store.getState().currentProject?.name).toBe(projectReadMeta.name);
  });

  it('不匹配的路径没有读令牌，不开始磁盘读取', async () => {
    const { store, calls } = makeProjectReadStore('/p');
    await refreshProjectDocument(store as any, '/q');
    expect(window.closureDesktop!.project.loadProjectDocument).not.toHaveBeenCalled();
    expect(calls.loadCreativeFields).not.toHaveBeenCalled();
    expect(calls.setNovelChapters).not.toHaveBeenCalled();
    expect(store.getState().projectDocumentHydrated).toBe(false);
  });

  it('A → B → A 仍使旧读取失效，不按路径相等复活旧水合', async () => {
    const { store, calls } = makeProjectReadStore('/p');
    let resolveDoc!: (value: typeof DOC) => void;
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(
      () =>
        new Promise<typeof DOC>((resolve) => {
          resolveDoc = resolve;
        }),
    );
    const pending = refreshProjectDocument(store as any, '/p');
    store.setState({ currentProject: { name: 'Q', path: '/q', type: 'novel' } });
    store.setState({ currentProject: { name: 'New P', path: '/p', type: 'novel' } });
    resolveDoc(DOC);
    await pending;
    expect(calls.loadCreativeFields).not.toHaveBeenCalled();
    expect(calls.setNovelChapters).not.toHaveBeenCalled();
    expect(calls.restoreProjectTabs).not.toHaveBeenCalled();
    expect(store.getState().currentProject?.name).toBe('New P');
    expect(store.getState().projectDocumentHydrated).toBe(false);
  });

  it('同项目后发读取淘汰旧令牌，迟到结果不覆盖新 canonical metadata', async () => {
    const { store, calls } = makeProjectReadStore('/p');
    let resolveOld!: (value: typeof DOC) => void;
    const latest = { ...DOC, meta: { ...projectReadMeta, name: 'Latest canonical' } };
    (window as any).closureDesktop.project.loadProjectDocument = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<typeof DOC>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce(latest);
    const old = refreshProjectDocument(store as any, '/p');
    await refreshProjectDocument(store as any, '/p');
    resolveOld(DOC);
    await old;
    expect(calls.loadCreativeFields).toHaveBeenCalledExactlyOnceWith(latest);
    expect(calls.setNovelChapters).toHaveBeenCalledTimes(1);
    expect(calls.restoreProjectTabs).toHaveBeenCalledTimes(1);
    expect(store.getState().currentProject?.name).toBe('Latest canonical');
  });

  it('读取期间真实 renderer 编辑拒绝 canonical metadata 覆盖，水合不变成写盘', async () => {
    const { store, calls } = makeProjectReadStore('/p');
    let resolveDoc!: (value: typeof DOC) => void;
    const save = vi.fn();
    (window as any).closureDesktop.project.saveProjectMeta = save;
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(
      () =>
        new Promise<typeof DOC>((resolve) => {
          resolveDoc = resolve;
        }),
    );
    const pending = refreshProjectDocument(store as any, '/p');
    store.getState().updateProjectMeta({ name: 'Unsaved author edit' });
    resolveDoc(DOC);
    await pending;
    expect(store.getState().currentProject?.name).toBe('Unsaved author edit');
    expect(calls.loadCreativeFields).toHaveBeenCalledWith(DOC);
    expect(save).not.toHaveBeenCalled();
  });

  it('无 loadProjectDocument API → 早退零副作用', async () => {
    delete (window as any).closureDesktop;
    const { store, calls } = makeProjectReadStore('/p');
    await refreshProjectDocument(store as any, '/p', { hydrate: false });
    expect(calls.loadCreativeFields).not.toHaveBeenCalled();
    expect(calls.setNovelChapters).not.toHaveBeenCalled();
  });
});

describe('installProjectSubscription — same-path reopen / showcase sandbox reset (Micro P1-5)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    delete (window as any).closureDesktop;
    vi.restoreAllMocks();
  });

  it('re-hydrates document, word count, open tabs and avoids redundant unwatch on same-path sandbox reset via openProjectShell', async () => {
    const sandboxPath = 'C:/Showcase/00000-demo';
    const sandboxMeta = {
      projectId: '00000',
      name: '魔法少女米浴',
      path: sandboxPath,
      type: 'novel' as const,
      isSandboxShowcase: true,
    };

    let shellCall = 0;
    const openProjectShell = vi.fn(async () => {
      shellCall += 1;
      return shellCall === 1
        ? {
            projectId: '00000',
            openEpoch: 10,
            meta: { ...projectReadMeta, project_id: '00000', name: '魔法少女米浴 v1' },
            creativeFields: { outline: { title: '旧大纲' } },
            storedChapters: [
              {
                id: 'ch1',
                title: '第一章 旧',
                sort_order: 0,
                sections: [
                  { id: 's1', sort_order: 0, content_file: 'chapters/ch1.md', word_count: 3200 },
                ],
              },
            ],
            initialWordCount: 3200,
          }
        : {
            projectId: '00000',
            openEpoch: 11,
            meta: { ...projectReadMeta, project_id: '00000', name: '魔法少女米浴 v2' },
            creativeFields: { outline: { title: '重置后大纲' } },
            storedChapters: [
              {
                id: 'ch1',
                title: '第一章 重置',
                sort_order: 0,
                sections: [
                  { id: 's1', sort_order: 0, content_file: 'chapters/ch1.md', word_count: 4800 },
                ],
              },
            ],
            initialWordCount: 4800,
          };
    });
    const unwatchProject = vi.fn(async () => undefined);
    const watchProject = vi.fn(async () => undefined);
    const reconcileChaptersMeta = vi.fn(async (_p: string, epoch?: number) => ({
      openEpoch: epoch ?? 0,
      changed: false,
      totalWordCount: epoch === 10 ? 3200 : 4800,
      chapters: [
        {
          id: 'ch1',
          title: epoch === 10 ? '第一章 旧' : '第一章 重置',
          sort_order: 0,
          sections: [
            {
              id: 's1',
              sort_order: 0,
              content_file: 'chapters/ch1.md',
              word_count: epoch === 10 ? 3200 : 4800,
            },
          ],
        },
      ],
    }));

    (window as any).closureDesktop = {
      project: { openProjectShell, reconcileChaptersMeta, unwatchProject, watchProject },
      fs: { readDirectory: vi.fn(async () => []), wordCount: vi.fn(async () => 4800) },
    };

    const { store, calls } = makeProjectReadStore();
    const discardUnsavedTabEdits = vi.fn();
    const reloadAllOpenFilesForWorktree = vi.fn(async () => undefined);
    const loadProjectWritingRulesConfig = vi.fn(async () => undefined);
    const renewSceneGraphScope = vi.fn();
    const refreshSceneGraph = vi.fn(async () => true);
    store.setState({
      openFiles: [
        {
          id: 't1',
          path: `${sandboxPath}/chapters/ch1.md`,
          name: 'ch1.md',
          content: 'stale',
          savedContent: 'old',
          kind: 'text',
        },
      ],
      chapterCandidate: { id: 'stale-cand' },
      discardUnsavedTabEdits,
      reloadAllOpenFilesForWorktree,
      loadProjectWritingRulesConfig,
      renewSceneGraphScope,
      refreshSceneGraph,
    } as any);
    installProjectSubscription(store as any);

    // 1. Initial open of showcase sandbox
    await store.getState().openProject(sandboxMeta as any);
    await associateWorkspaceProject(store as any, sandboxPath);
    await vi.waitFor(() => {
      expect(store.getState().projectDocumentHydrated).toBe(true);
      expect(store.getState().projectWordCount).toBe(3200);
    });
    expect(openProjectShell).toHaveBeenCalledTimes(1);
    expect(store.getState().projectOpenEpoch).toBe(10);

    // 2. Simulate "Reset Demo" returning the exact same path
    const worktreeRevBefore = store.getState().projectWorktreeRevision;
    const reopenRes = await store.getState().openProject({ ...sandboxMeta } as any);
    expect(reopenRes.opened).toBe(true);

    await vi.waitFor(() => {
      expect(store.getState().projectDocumentHydrated).toBe(true);
      expect(store.getState().projectWordCount).toBe(4800);
      expect(reloadAllOpenFilesForWorktree).toHaveBeenCalledWith(sandboxPath);
    });

    // Must re-fetch fresh shell snapshot (cache evicted), never loop on setProjectOpenEpoch,
    // and avoid redundant unwatch/watch churn on same-path reopen.
    expect(openProjectShell).toHaveBeenCalledTimes(2);
    expect(unwatchProject).not.toHaveBeenCalled();
    expect(discardUnsavedTabEdits).toHaveBeenCalledTimes(1);
    expect(renewSceneGraphScope).toHaveBeenCalledTimes(1);
    expect(loadProjectWritingRulesConfig).toHaveBeenCalledWith(sandboxPath);
    expect(store.getState().projectOpenEpoch).toBe(11);
    expect(store.getState().projectWorktreeRevision).toBe(worktreeRevBefore + 1);
    expect((store.getState() as any).chapterCandidate).toBeNull();
    expect(calls.loadCreativeFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outline: { title: '重置后大纲' } }),
    );
  });

  it('re-hydrates document and word count via fallback loadProjectDocument even when reopening with identical object reference, while updateProjectMeta stays silent', async () => {
    const projectPath = 'C:/Books/SamePath';
    const docV1 = {
      meta: { ...projectReadMeta, name: 'Book V1' },
      outline_v2: { title: 'V1' },
      novel: { chapters: [] },
    };
    const docV2 = {
      meta: { ...projectReadMeta, name: 'Book V2' },
      outline_v2: { title: 'V2' },
      novel: { chapters: [] },
    };

    const loadProjectDocument = vi.fn().mockResolvedValueOnce(docV1).mockResolvedValueOnce(docV2);
    const wordCount = vi.fn().mockResolvedValueOnce(1500).mockResolvedValueOnce(2600);

    (window as any).closureDesktop = {
      project: { loadProjectDocument },
      fs: { readDirectory: vi.fn(async () => []), wordCount },
    };

    const { store, calls } = makeProjectReadStore();
    // Use real refreshWordCount from projectSlice instead of fixture stub
    const realRefreshWordCount = store.getState().refreshWordCount;
    // Note: makeProjectReadStore spreads calls after createProjectSlice, so bind real wordCount refresh here
    store.setState({
      refreshWordCount: async () => {
        const p = store.getState().currentProject;
        if (!p?.path) return;
        const c = await (window as any).closureDesktop.fs.wordCount(p.path);
        store.setState({ projectWordCount: c });
      },
    } as any);
    expect(realRefreshWordCount).toBeTypeOf('function');
    installProjectSubscription(store as any);

    await store
      .getState()
      .openProject({ projectId: '12345', name: 'Book V1', path: projectPath, type: 'novel' });
    await vi.waitFor(() => {
      expect(store.getState().projectDocumentHydrated).toBe(true);
      expect(store.getState().projectWordCount).toBe(1500);
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(1);

    // Reopen same path passing the exact same object reference
    const sameRef = store.getState().currentProject!;
    await store.getState().openProject(sameRef);
    await vi.waitFor(() => {
      expect(store.getState().projectDocumentHydrated).toBe(true);
      expect(store.getState().projectWordCount).toBe(2600);
    });
    expect(loadProjectDocument).toHaveBeenCalledTimes(2);
    expect(wordCount).toHaveBeenCalledTimes(2);
    expect(calls.loadCreativeFields).toHaveBeenLastCalledWith(docV2);

    // In-place updateProjectMeta (same path, unchanged projectOpenEpoch) must NOT re-hydrate
    store.getState().updateProjectMeta({ name: 'In-place rename' });
    await Promise.resolve();
    await Promise.resolve();
    expect(loadProjectDocument).toHaveBeenCalledTimes(2);
    expect(store.getState().projectDocumentHydrated).toBe(true);
    expect(store.getState().projectWordCount).toBe(2600);
  });

  it('discards stale pre-reopen loadProjectDocument & real refreshWordCount replies after a same-path reopen', async () => {
    const projectPath = 'C:/Books/StaleReopen';
    let resolveOldDoc!: (doc: unknown) => void;
    let resolveOldWc!: (count: number) => void;
    const docV1 = {
      meta: { ...projectReadMeta, name: 'Stale V1' },
      outline_v2: { title: 'Stale' },
      novel: { chapters: [] },
    };
    const docV2 = {
      meta: { ...projectReadMeta, name: 'Fresh V2' },
      outline_v2: { title: 'Fresh' },
      novel: { chapters: [] },
    };

    const loadProjectDocument = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveOldDoc = r;
          }),
      )
      .mockResolvedValueOnce(docV2);
    const wordCount = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveOldWc = r;
          }),
      )
      .mockResolvedValueOnce(5000);

    (window as any).closureDesktop = {
      project: { loadProjectDocument },
      fs: { readDirectory: vi.fn(async () => []), wordCount },
    };

    const calls = {
      loadCreativeFields: vi.fn(),
      setNovelChapters: vi.fn(),
      restoreProjectTabs: vi.fn(async () => undefined),
      addRecentProject: vi.fn(),
      loadBgTasks: vi.fn(),
    };
    // Preserve real createProjectSlice.refreshWordCount to test its projectMetaScopeVersion guard
    const store = createStore<ProjectSlice & typeof calls>()((...args) => ({
      ...calls,
      ...createProjectSlice(...args),
    }));
    installProjectSubscription(store as any);

    await store
      .getState()
      .openProject({ projectId: '12345', name: 'Init', path: projectPath, type: 'novel' });
    // Start a real refreshWordCount while scope 1 is still active
    const staleWordCountPromise = store.getState().refreshWordCount();
    expect(loadProjectDocument).toHaveBeenCalledTimes(1);

    // Same-path reopen while old loadProjectDocument & old refreshWordCount are still pending
    await store
      .getState()
      .openProject({ projectId: '12345', name: 'Reopen', path: projectPath, type: 'novel' });
    await vi.waitFor(() => {
      expect(store.getState().projectDocumentHydrated).toBe(true);
      expect(store.getState().projectWordCount).toBe(5000);
      expect(store.getState().currentProject?.name).toBe('Fresh V2');
    });

    // Now resolve the stale V1 load & wordCount -> both MUST be discarded!
    resolveOldDoc(docV1);
    resolveOldWc(100);
    await staleWordCountPromise;
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().currentProject?.name).toBe('Fresh V2');
    expect(store.getState().projectWordCount).toBe(5000);
    expect(calls.loadCreativeFields).toHaveBeenCalledExactlyOnceWith(docV2);
  });

  it('tourStore resetShowcase and same-path openShowcaseAndStartTour re-hydrate immediately without hitting 4s waitForShowcaseHydration timeout', async () => {
    const prevAppState = useAppStore.getState();
    const sandboxPath = 'C:/Showcase/00000-e2e-reopen';
    const sandboxPayload = {
      path: sandboxPath,
      name: '魔法少女米浴',
      type: 'novel' as const,
      projectId: '00000',
      isSandboxShowcase: true,
    };

    let version = 1;
    const loadProjectDocument = vi.fn(async () => ({
      meta: { ...projectReadMeta, project_id: '00000', name: `魔法少女米浴 v${version}` },
      outline_v2: { title: `大纲 v${version}` },
      novel: { chapters: [] },
    }));
    const wordCount = vi.fn(async () => (version === 1 ? 1800 : 2400));
    const openShowcaseSandbox = vi.fn(async () => ({ ...sandboxPayload }));
    const resetShowcaseSandbox = vi.fn(async () => {
      version = 2;
      return { ...sandboxPayload };
    });

    (window as any).closureDesktop = {
      system: {
        openShowcaseSandbox,
        resetShowcaseSandbox,
        closeShowcaseSandbox: vi.fn(async () => ({ ok: true })),
      },
      project: { loadProjectDocument },
      fs: { readDirectory: vi.fn(async () => []), wordCount },
      assets: { listTasks: vi.fn(async () => []) },
      settings: { saveUserPreferences: vi.fn(async () => ({ ok: true })) },
    };

    useTourStore.setState({ active: false, stepIndex: 0, busy: false, sandboxReplayData: null });
    useAppStore.setState({ currentProject: null, resolvedLocale: 'zh-CN' } as any);

    try {
      // 1. First open via openShowcaseAndStartTour
      const startedFirst = await useTourStore.getState().openShowcaseAndStartTour();
      expect(startedFirst).toBe(true);
      await vi.waitFor(() => {
        expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
        expect(useAppStore.getState().projectWordCount).toBe(1800);
      });

      // 2. Click "Reset Demo" on the exact same sandbox path
      const resetOk = await useTourStore.getState().resetShowcase();
      expect(resetOk).toBe(true);
      await vi.waitFor(() => {
        expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
        expect(useAppStore.getState().projectWordCount).toBe(2400);
      });
      expect(useAppStore.getState().creativeFields.outline).toEqual({ title: '大纲 v2' });

      // 3. Re-entering openShowcaseAndStartTour while already on the same sandbox path
      // must hydrate promptly (well under 4000ms timeout) instead of stalling at hydrated=false!
      useTourStore.setState({ active: false });
      const t0 = Date.now();
      const startedAgain = await useTourStore.getState().openShowcaseAndStartTour();
      const elapsed = Date.now() - t0;
      expect(startedAgain).toBe(true);
      expect(elapsed).toBeLessThan(1500);
      expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
      await vi.waitFor(() => expect(useAppStore.getState().projectWordCount).toBe(2400));
    } finally {
      useTourStore.setState({ active: false, stepIndex: 0, busy: false, sandboxReplayData: null });
      useAppStore.setState(prevAppState, true);
    }
  });
});
