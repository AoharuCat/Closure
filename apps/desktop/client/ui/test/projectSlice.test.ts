import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import {
  createCreativeFieldsSlice,
  type CreativeFieldsSlice,
} from '../src/shared/store/creativeFieldsSlice';
import {
  createNovelChapterSlice,
  type NovelChapterSlice,
} from '../src/shared/store/novelChapterSlice';
import {
  createRecentProjectsSlice,
  type RecentProjectsSlice,
} from '../src/shared/store/recentProjectsSlice';
import {
  createBackgroundTasksSlice,
  type BackgroundTasksSlice,
} from '../src/shared/store/backgroundTasksSlice';
import { installProjectSubscription } from '../src/shared/store/projectSubscription';
import { refreshProjectDocument } from '../src/shared/store/projectSubscription';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { loadLastProject, persistLastProject } from '../src/shared/store/workspaceSession';
import type { ModelConfig } from '@closure/shared-contracts';

declare global {
  interface Window {
    closureDesktop: any;
  }
}

type TestState = ProjectSlice &
  CreativeFieldsSlice &
  NovelChapterSlice &
  RecentProjectsSlice &
  BackgroundTasksSlice & {
    modelConfig: ModelConfig;
  };

const EMPTY_MODEL_CONFIG: ModelConfig = { keys: [] };

const useTestStore = create<TestState>()((...a) => ({
  modelConfig: EMPTY_MODEL_CONFIG,
  ...createProjectSlice(...a),
  ...createCreativeFieldsSlice(...a),
  ...createNovelChapterSlice(...a),
  ...createRecentProjectsSlice(...a),
  ...createBackgroundTasksSlice(...a),
}));

// The clear-old-data / load-new-document behavior moved out of openProject
// into a store subscription on currentProject (see projectSubscription.ts).
// Install it on the test store so we exercise the CURRENT wiring.
installProjectSubscription(useTestStore as any);

function resetStore() {
  runProjectResets();
  useTestStore.setState({
    currentProject: null,
    activeModule: 'overview',
    creativeFields: {},
    fieldMetadata: {},
    activeCreativeTab: 'world_setting',
    pendingPatchBySession: {},
    novelChapters: [],
    activeChapterId: null,
    chapterCandidate: null,
    chapterCandidateStatus: 'idle',
    chapterCandidateError: null,
    memoryEntries: [],
    selectedNovelRef: null,
    autoModeState: null,
    autoModeError: null,
    recentProjects: [],
    bgTasks: [],
    hasDirtyFiles: () => false,
    saveAllOpenFiles: async () => ({ failed: [] }),
  } as any);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 32; i++) {
    await Promise.resolve();
  }
}

describe('projectSlice regressions', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = {
      project: {
        loadProjectDocument: vi.fn(async () => null),
        syncChaptersMeta: vi.fn(async () => ({ ok: true })),
      },
      assets: { listTasks: vi.fn(async () => []) },
      setting: { syncField: vi.fn(async () => undefined) },
      fs: {
        readDirectory: vi.fn(async () => []),
        readFile: vi.fn(async () => null),
        pathExists: vi.fn(async () => true),
        wordCount: vi.fn(async () => 0),
      },
    };
  });

  it('会持久化并恢复上次打开的项目', async () => {
    useTestStore.getState().openProject({
      name: 'Last Project',
      path: '/last-project',
      type: 'novel',
      logline: '上次写到这里',
    });
    await flushMicrotasks();

    useTestStore.setState({
      currentProject: null,
      projectDocumentHydrated: false,
      projectWordCount: 0,
    });

    useTestStore.getState().restoreLastProject();
    await flushMicrotasks();

    expect(useTestStore.getState().currentProject).toMatchObject({
      name: 'Last Project',
      path: '/last-project',
      type: 'novel',
      logline: '上次写到这里',
    });
  });

  // dogfood #16 回归：启动恢复最近项目前先 probe 可达性。目录已被删除（pathExists
  // → false）或路径在 allowed-roots 之外（invoke reject）时，不再对坏路径连发
  // load-document/read-directory/watch 刷错误屏、停在坏工作区，而是清掉
  // lastProject 记录回落项目列表。
  it('最近项目目录已不存在时会清掉记录并停在项目列表', async () => {
    (window as any).closureDesktop.fs.pathExists = vi.fn(async () => false);
    persistLastProject({ name: 'Gone Project', path: '/gone-project', type: 'novel' });

    useTestStore.getState().restoreLastProject();
    await flushMicrotasks();

    expect(useTestStore.getState().currentProject).toBeNull();
    expect(loadLastProject()).toBeNull();
    expect((window as any).closureDesktop.fs.pathExists).toHaveBeenCalledWith('/gone-project');
    expect((window as any).closureDesktop.project.loadProjectDocument).not.toHaveBeenCalled();
  });

  it('最近项目路径在允许范围外（probe reject）时同样回落项目列表', async () => {
    (window as any).closureDesktop.fs.pathExists = vi.fn(() =>
      Promise.reject(new Error('Path outside allowed scope')),
    );
    persistLastProject({ name: 'Outside', path: 'F:\\elsewhere\\project', type: 'novel' });

    useTestStore.getState().restoreLastProject();
    await flushMicrotasks();

    expect(useTestStore.getState().currentProject).toBeNull();
    expect(loadLastProject()).toBeNull();
    expect((window as any).closureDesktop.project.loadProjectDocument).not.toHaveBeenCalled();
  });

  // ── CR-T2-002（2026-08-25）：probe 三态判定——桥缺失/非范围外异常**保留记录** ──
  // 旧写法 `await ...?.pathExists?.() === true` 在桥缺失时 undefined === true 也走清记录
  // 分支：瞬断/旧 preload 会销毁用户记录（下次启动再也回不来）。

  it('CR-T2-002: 桥缺失（pathExists 未注入）→ 保留记录、本次不恢复、不清记录', async () => {
    (window as any).closureDesktop.fs.pathExists = undefined;
    persistLastProject({ name: 'Kept', path: '/kept-project', type: 'novel' });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    useTestStore.getState().restoreLastProject();
    await flushMicrotasks();

    expect(useTestStore.getState().currentProject).toBeNull(); // 本次不恢复
    expect(loadLastProject()).toMatchObject({ path: '/kept-project' }); // 记录保留
    expect((window as any).closureDesktop.project.loadProjectDocument).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('CR-T2-002: probe reject 非范围外（IPC 瞬断）→ 保留记录、本次不恢复', async () => {
    (window as any).closureDesktop.fs.pathExists = vi.fn(() =>
      Promise.reject(new Error('Error processing argument')),
    );
    persistLastProject({ name: 'Kept2', path: '/kept-project-2', type: 'novel' });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    useTestStore.getState().restoreLastProject();
    await flushMicrotasks();

    expect(useTestStore.getState().currentProject).toBeNull();
    expect(loadLastProject()).toMatchObject({ path: '/kept-project-2' });
    expect((window as any).closureDesktop.project.loadProjectDocument).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('更新当前项目元数据时会同步上次打开项目快照', () => {
    useTestStore.getState().openProject({
      name: 'Old Name',
      path: '/last-project',
      type: 'novel',
      logline: '旧一句话',
      coverImage: '/last-project/old.png',
    });

    useTestStore.getState().updateProjectMeta({
      name: 'New Name',
      logline: '新一句话',
      coverImage: '/last-project/new.png',
    });

    expect(loadLastProject()).toMatchObject({
      name: 'New Name',
      path: '/last-project',
      type: 'novel',
      logline: '新一句话',
      coverImage: '/last-project/new.png',
    });
  });

  it('openProject 会在保存失败时保留当前项目', async () => {
    const saving = deferred<{ failed: string[] }>();
    const saveAllOpenFiles = vi.fn(() => saving.promise);
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    useTestStore.setState({
      currentProject: { name: 'Project A', path: '/project-a', type: 'novel' },
      hasDirtyFiles: () => true,
      saveAllOpenFiles,
      setSaveStatus: vi.fn(),
      setLastSavedAt: vi.fn(),
    } as any);

    useTestStore.getState().openProject({ name: 'Project B', path: '/project-b', type: 'novel' });
    expect(useTestStore.getState().currentProject?.path).toBe('/project-a');

    saving.resolve({ failed: ['/project-a/chapter.md'] });
    await flushMicrotasks();

    expect(useTestStore.getState().currentProject?.path).toBe('/project-a');
    expect(saveAllOpenFiles).toHaveBeenCalledTimes(1);
  });

  it('openProject 会等待当前项目保存成功后再切换', async () => {
    const saving = deferred<{ failed: string[] }>();
    const saveAllOpenFiles = vi.fn(() => saving.promise);
    let dirty = true;
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    useTestStore.setState({
      currentProject: { name: 'Project A', path: '/project-a', type: 'novel' },
      hasDirtyFiles: () => dirty,
      saveAllOpenFiles,
      setSaveStatus: vi.fn(),
      setLastSavedAt: vi.fn(),
    } as any);

    useTestStore.getState().openProject({ name: 'Project B', path: '/project-b', type: 'novel' });
    expect(useTestStore.getState().currentProject?.path).toBe('/project-a');

    dirty = false;
    saving.resolve({ failed: [] });
    await flushMicrotasks();

    expect(useTestStore.getState().currentProject?.path).toBe('/project-b');
    expect(saveAllOpenFiles).toHaveBeenCalledTimes(1);
  });

  it('openProject 会等待项目元数据保存后再切换', async () => {
    const savingMeta = deferred<{ ok: boolean }>();
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    (window as any).closureDesktop.project.saveProjectMeta = vi.fn(() => savingMeta.promise);
    useTestStore.setState({
      currentProject: { name: 'Project A', path: '/project-a', type: 'novel' },
      hasDirtyFiles: () => false,
    } as any);
    useTestStore.getState().updateProjectMeta({ name: 'Project A edited' });

    useTestStore.getState().openProject({ name: 'Project B', path: '/project-b', type: 'novel' });

    expect(useTestStore.getState().currentProject?.path).toBe('/project-a');
    expect((window as any).closureDesktop.project.saveProjectMeta).toHaveBeenCalledWith(
      '/project-a',
      expect.objectContaining({ name: 'Project A edited' }),
    );

    savingMeta.resolve({ ok: true });
    await flushMicrotasks();
    expect(useTestStore.getState().currentProject?.path).toBe('/project-b');
  });

  it('flushDirty 保存失败时会返回失败路径且不标记为已保存', async () => {
    const setSaveStatus = vi.fn();
    const setLastSavedAt = vi.fn();
    useTestStore.setState({
      hasDirtyFiles: () => true,
      saveAllOpenFiles: vi.fn(async () => ({ failed: ['/project/a.md'] })),
      setSaveStatus,
      setLastSavedAt,
    } as any);

    await expect(useTestStore.getState().flushDirty()).resolves.toEqual({
      failed: ['/project/a.md'],
    });
    expect(setSaveStatus.mock.calls).toEqual([['saving'], ['error']]);
    expect(setLastSavedAt).not.toHaveBeenCalled();
  });

  it('refreshWordCount 保存失败时不会发布旧磁盘字数', async () => {
    useTestStore.setState({
      currentProject: { name: 'Project', path: '/project', type: 'novel' },
      hasDirtyFiles: () => true,
      saveAllOpenFiles: vi.fn(async () => ({ failed: ['/project/a.md'] })),
      setSaveStatus: vi.fn(),
      setLastSavedAt: vi.fn(),
    } as any);

    await useTestStore.getState().refreshWordCount();

    expect((window as any).closureDesktop.fs.wordCount).not.toHaveBeenCalled();
    expect(useTestStore.getState().projectWordCount).toBe(0);
  });

  it('closeProject 保存失败时会保留当前项目', async () => {
    useTestStore.setState({
      currentProject: { name: 'Project', path: '/project', type: 'novel' },
      hasDirtyFiles: () => true,
      saveAllOpenFiles: vi.fn(async () => ({ failed: ['/project/a.md'] })),
    } as any);

    await expect(useTestStore.getState().closeProject()).resolves.toEqual({
      closed: false,
      failed: ['/project/a.md'],
    });
    expect(useTestStore.getState().currentProject?.path).toBe('/project');
  });

  it('closeProject 保存期间切换项目时不会关闭新项目', async () => {
    const saving = deferred<{ failed: string[] }>();
    useTestStore.setState({
      currentProject: { name: 'Project A', path: '/project-a', type: 'novel' },
      hasDirtyFiles: () => true,
      saveAllOpenFiles: vi.fn(() => saving.promise),
      setSaveStatus: vi.fn(),
      setLastSavedAt: vi.fn(),
    } as any);

    const closing = useTestStore.getState().closeProject();
    useTestStore.setState({
      currentProject: { name: 'Project B', path: '/project-b', type: 'novel' },
      projectDocumentHydrated: true,
      projectWordCount: 123,
    });
    saving.resolve({ failed: [] });

    await expect(closing).resolves.toMatchObject({ closed: false });
    expect(useTestStore.getState().currentProject?.path).toBe('/project-b');
  });

  it('openProject 失败或无 novel 数据时会清空旧章节和创作字段', async () => {
    useTestStore.setState({
      creativeFields: { outline: { title: '旧提纲' } },
      novelChapters: [
        {
          id: 'ch_old',
          title: '旧章节',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/old.md', wordCount: 100 }],
        },
      ],
    });

    useTestStore.getState().openProject({
      name: 'Script Project',
      path: '/script-project',
      type: 'script',
    });
    await flushMicrotasks();

    expect(useTestStore.getState().creativeFields).toEqual({});
    expect(useTestStore.getState().novelChapters).toEqual([]);
  });

  it('项目切换后，旧项目迟到的 loadProjectDocument 结果不会污染当前项目', async () => {
    const first = deferred<any>();
    const second = deferred<any>();

    (window as any).closureDesktop.project.loadProjectDocument = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    (window as any).closureDesktop.fs.readDirectory = vi.fn(async () => [
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [{ name: 'ch_b.md', path: '/chapters/ch_b.md', isDir: false }],
      },
    ]);
    (window as any).closureDesktop.fs.readFile = vi.fn(async () => '# B 章节\n\nB 正文');

    useTestStore.getState().openProject({
      name: 'Project A',
      path: '/project-a',
      type: 'novel',
    });
    useTestStore.getState().openProject({
      name: 'Project B',
      path: '/project-b',
      type: 'novel',
    });

    second.resolve({
      meta: { id: 'b' },
      novel: {
        chapters: [
          {
            id: 'ch_b',
            title: 'B 章节',
            sort_order: 0,
            status: 'draft',
            sections: [
              { id: 'ch_b_s1', sort_order: 0, content_file: 'chapters/b.md', word_count: 12 },
            ],
          },
        ],
      },
      outline_v2: { title: 'B 提纲' },
    });
    await flushMicrotasks();

    first.resolve({
      meta: { id: 'a' },
      novel: {
        chapters: [
          {
            id: 'ch_a',
            title: 'A 章节',
            sort_order: 0,
            status: 'draft',
            sections: [
              { id: 'ch_a_s1', sort_order: 0, content_file: 'chapters/a.md', word_count: 99 },
            ],
          },
        ],
      },
      outline_v2: { title: 'A 提纲' },
    });
    await flushMicrotasks();

    expect(useTestStore.getState().currentProject?.path).toBe('/project-b');
    expect(useTestStore.getState().creativeFields.outline).toEqual({ title: 'B 提纲' });
    expect(useTestStore.getState().novelChapters.map((ch) => ch.id)).toEqual(['ch_b']);
  });

  it('打开手写 chapters 目录的项目时，会从磁盘派生章节元数据', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(async () => ({
      meta: { id: 'manual' },
      outline_v2: { title: '手写项目' },
    }));
    (window as any).closureDesktop.fs.readDirectory = vi.fn(async () => [
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [
          { name: '第10章.md', path: '/chapters/第10章.md', isDir: false },
          { name: '第2章.md', path: '/chapters/第2章.md', isDir: false },
          { name: '第1章.md', path: '/chapters/第1章.md', isDir: false },
          { name: 'notes.txt', path: '/chapters/notes.txt', isDir: false },
        ],
      },
    ]);
    (window as any).closureDesktop.fs.readFile = vi.fn(async (fullPath: string) => {
      if (fullPath.endsWith('/第1章.md')) return '# 开篇\n\n第一章正文';
      if (fullPath.endsWith('/第2章.md')) return '# 第二章\n\n第二章正文';
      if (fullPath.endsWith('/第10章.md')) return '# 第十章\n\n第十章正文';
      return null;
    });

    useTestStore.getState().openProject({
      name: 'Manual Project',
      path: '/manual-project',
      type: 'novel',
    });
    await flushMicrotasks();

    expect(useTestStore.getState().novelChapters.map((ch) => ch.id)).toEqual([
      '第1章',
      '第2章',
      '第10章',
    ]);
    expect(useTestStore.getState().novelChapters[0]).toMatchObject({
      id: '第1章',
      title: '开篇',
      status: 'draft',
      sections: [{ contentFile: 'chapters/第1章.md', wordCount: 7 }],
    });
    expect((window as any).closureDesktop.project.syncChaptersMeta).toHaveBeenLastCalledWith(
      '/manual-project',
      [
        expect.objectContaining({
          id: '第1章',
          sections: [expect.objectContaining({ content_file: 'chapters/第1章.md', word_count: 7 })],
        }),
        expect.objectContaining({
          id: '第2章',
          sections: [expect.objectContaining({ content_file: 'chapters/第2章.md', word_count: 8 })],
        }),
        expect.objectContaining({
          id: '第10章',
          sections: [
            expect.objectContaining({ content_file: 'chapters/第10章.md', word_count: 8 }),
          ],
        }),
      ],
      // R5 外部写守卫：派生持久化时带上「已见章 id」= 本轮派生集。
      ['第1章', '第2章', '第10章'],
    );
  });

  it('磁盘派生章节会保留 project.yaml 里的标题状态和摘要', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(async () => ({
      meta: { id: 'manual' },
      novel: {
        chapters: [
          {
            id: '第1章',
            title: '用户改过的标题',
            sort_order: 9,
            status: 'final',
            summary: '用户摘要',
            summary_source: 'user',
            sections: [
              {
                id: 'old-section',
                sort_order: 0,
                content_file: 'chapters/旧文件.md',
                word_count: 99,
              },
            ],
          },
        ],
      },
    }));
    (window as any).closureDesktop.fs.readDirectory = vi.fn(async () => [
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [
          { name: '第1章.md', path: '/chapters/第1章.md', isDir: false },
          { name: '第2章.md', path: '/chapters/第2章.md', isDir: false },
        ],
      },
    ]);
    (window as any).closureDesktop.fs.readFile = vi.fn(async (fullPath: string) => {
      if (fullPath.endsWith('/第1章.md')) return '# 磁盘标题\n\n第一章正文';
      if (fullPath.endsWith('/第2章.md')) return '# 新增章节\n\n第二章正文';
      return null;
    });

    useTestStore.getState().openProject({
      name: 'Manual Project',
      path: '/manual-project',
      type: 'novel',
    });
    await flushMicrotasks();

    expect(useTestStore.getState().novelChapters).toMatchObject([
      {
        id: '第1章',
        title: '用户改过的标题',
        status: 'final',
        summary: '用户摘要',
        summarySource: 'user',
        sections: [{ id: 'old-section', contentFile: 'chapters/第1章.md', wordCount: 9 }],
      },
      {
        id: '第2章',
        title: '新增章节',
        status: 'draft',
        sections: [{ contentFile: 'chapters/第2章.md', wordCount: 9 }],
      },
    ]);
  });

  // R5 F-507: a save broadcast refresh must not write the same chapter index
  // back to project.yaml; that write used to broadcast the next refresh forever.
  it('空章节项目打开和回声刷新均不发起章节写入', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(async () => ({
      meta: { name: 'Empty' },
      novel: { chapters: [] },
    }));
    await useTestStore.getState().openProject({ name: 'Empty', path: '/empty', type: 'novel' });
    await flushMicrotasks();
    await refreshProjectDocument(useTestStore as any, '/empty', { hydrate: false });
    expect((window as any).closureDesktop.project.syncChaptersMeta).not.toHaveBeenCalled();
  });

  it('稳定章节刷新静止，章节文件正文变化只同步一次并收敛', async () => {
    const doc = {
      meta: { name: 'Novel' },
      novel: {
        chapters: [
          {
            id: 'one',
            title: 'One',
            sort_order: 0,
            status: 'draft',
            sections: [
              { id: 'one_main', sort_order: 0, content_file: 'chapters/one.md', word_count: 2 },
            ],
          },
        ],
      },
    };
    let content = '# One\nText';
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(async () =>
      structuredClone(doc),
    );
    (window as any).closureDesktop.fs.readDirectory = vi.fn(async () => [
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [{ name: 'one.md', path: '/chapters/one.md', isDir: false }],
      },
    ]);
    (window as any).closureDesktop.fs.readFile = vi.fn(async () => content);
    const sync = vi.fn(async (_path: string, chapters: any[]) => {
      doc.novel.chapters[0].sections[0].word_count = chapters[0].sections[0].word_count;
      return { ok: true };
    });
    (window as any).closureDesktop.project.syncChaptersMeta = sync;
    await useTestStore.getState().openProject({ name: 'Novel', path: '/stable', type: 'novel' });
    await flushMicrotasks();
    await refreshProjectDocument(useTestStore as any, '/stable', { hydrate: false });
    expect(sync).not.toHaveBeenCalled();
    content = '# One\nText more';
    await refreshProjectDocument(useTestStore as any, '/stable', { hydrate: false });
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    await refreshProjectDocument(useTestStore as any, '/stable', { hydrate: false });
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('项目 meta 的 ok:false 保持待存，并阻止切换直到重试成功', async () => {
    const saveMeta = vi.fn(async () => ({ ok: false, error: 'EPERM C:/tmp/project.yaml.tmp' }));
    (window as any).closureDesktop.project.saveProjectMeta = saveMeta;
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    const setSaveStatus = vi.fn();
    useTestStore.setState({
      currentProject: { name: 'A', path: '/a', type: 'novel' },
      setSaveStatus,
      hasDirtyFiles: () => false,
    } as any);
    useTestStore.getState().updateProjectMeta({ name: 'A edited' });
    expect(await useTestStore.getState().flushDirty()).toMatchObject({
      error: expect.stringContaining('EPERM'),
    });
    expect(setSaveStatus).toHaveBeenLastCalledWith('error');
    expect(
      (await useTestStore.getState().openProject({ name: 'B', path: '/b', type: 'novel' })).opened,
    ).toBe(false);
    expect(useTestStore.getState().currentProject?.path).toBe('/a');
    saveMeta.mockResolvedValue({ ok: true, error: '' });
    expect(await useTestStore.getState().flushDirty()).toEqual({ failed: [] });
    expect(setSaveStatus).toHaveBeenLastCalledWith('saved');
    expect(
      (await useTestStore.getState().openProject({ name: 'B', path: '/b', type: 'novel' })).opened,
    ).toBe(true);
  });

  it('章节元数据失败后仍待存，重试会保存当前快照', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    const sync = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'EPERM C:/tmp/project.yaml.tmp' })
      .mockResolvedValue({ ok: true });
    (window as any).closureDesktop.project.syncChaptersMeta = sync;
    const setSaveStatus = vi.fn();
    useTestStore.setState({
      currentProject: { name: 'A', path: '/a', type: 'novel' },
      setSaveStatus,
      hasDirtyFiles: () => false,
    } as any);
    useTestStore
      .getState()
      .setNovelChapters([{ id: 'one', title: 'One', sortOrder: 0, status: 'draft', sections: [] }]);
    await flushMicrotasks();
    expect(useTestStore.getState().chaptersMetaPending).toBe(true);
    expect(setSaveStatus).toHaveBeenLastCalledWith('error');
    // A prior candidate accept may have failed while this same chapter
    // snapshot stayed pending. A successful retry clears its stale badge.
    useTestStore.setState({
      chapterCandidateStatus: 'failed',
      chapterCandidateError: 'novelChapter.acceptFailed',
      chapterCandidate: null,
    });
    expect(await useTestStore.getState().flushDirty()).toEqual({ failed: [] });
    expect(useTestStore.getState().chaptersMetaPending).toBe(false);
    expect(useTestStore.getState().chapterCandidateStatus).toBe('accepted');
    expect(useTestStore.getState().chapterCandidateError).toBeNull();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(setSaveStatus).toHaveBeenLastCalledWith('saved');
  });

  it('章节元数据仍失败时不能关闭或切换项目', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    (window as any).closureDesktop.project.syncChaptersMeta = vi.fn(async () => ({
      ok: false,
      error: 'EPERM',
    }));
    useTestStore.setState({
      currentProject: { name: 'A', path: '/a', type: 'novel' },
      hasDirtyFiles: () => false,
    } as any);
    useTestStore
      .getState()
      .setNovelChapters([{ id: 'one', title: 'One', sortOrder: 0, status: 'draft', sections: [] }]);
    await vi.waitFor(() => expect(useTestStore.getState().chaptersMetaPending).toBe(true));
    expect((await useTestStore.getState().closeProject()).closed).toBe(false);
    expect(
      (await useTestStore.getState().openProject({ name: 'B', path: '/b', type: 'novel' })).opened,
    ).toBe(false);
    expect(useTestStore.getState().currentProject?.path).toBe('/a');
  });

  it('无关文本保存成功不能覆盖章节元数据失败状态', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    (window as any).closureDesktop.project.syncChaptersMeta = vi.fn(async () => ({
      ok: false,
      error: 'EBUSY',
    }));
    let fileDirty = false;
    const setSaveStatus = vi.fn();
    const setLastSavedAt = vi.fn();
    useTestStore.setState({
      currentProject: { name: 'A', path: '/a', type: 'novel' },
      hasDirtyFiles: () => fileDirty,
      saveAllOpenFiles: vi.fn(async () => {
        fileDirty = false;
        return { failed: [] };
      }),
      setSaveStatus,
      setLastSavedAt,
    } as any);
    useTestStore
      .getState()
      .setNovelChapters([{ id: 'one', title: 'One', sortOrder: 0, status: 'draft', sections: [] }]);
    await vi.waitFor(() => expect(setSaveStatus).toHaveBeenLastCalledWith('error'));
    fileDirty = true;
    expect(await useTestStore.getState().flushDirty()).toMatchObject({ error: 'EBUSY' });
    expect(fileDirty).toBe(false);
    expect(setSaveStatus).toHaveBeenLastCalledWith('error');
    expect(setLastSavedAt).not.toHaveBeenCalled();
  });

  it('旧项目迟到的章节保存失败不能污染新项目状态', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    const oldSave = deferred<{ ok: boolean; error?: string }>();
    const sync = vi.fn(() => oldSave.promise);
    (window as any).closureDesktop.project.syncChaptersMeta = sync;
    const setSaveStatus = vi.fn();
    useTestStore.setState({
      currentProject: { name: 'A', path: '/a', type: 'novel' },
      hasDirtyFiles: () => false,
      setSaveStatus,
    } as any);
    useTestStore
      .getState()
      .setNovelChapters([{ id: 'one', title: 'One', sortOrder: 0, status: 'draft', sections: [] }]);
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    // An external project switch/reset during IPC flight invalidates its scope.
    useTestStore.setState({ currentProject: { name: 'B', path: '/b', type: 'novel' } });
    const callsAtSwitch = setSaveStatus.mock.calls.length;
    oldSave.resolve({ ok: false, error: 'EPERM /a/project.yaml.tmp' });
    await flushMicrotasks();
    expect(useTestStore.getState().currentProject?.path).toBe('/b');
    expect(useTestStore.getState().chaptersMetaPending).toBe(false);
    expect(setSaveStatus.mock.calls.length).toBe(callsAtSwitch);
  });

  it('旧项目文件保存结束后不继续冲刷新项目章节', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    const oldFileSave = deferred<{ failed: string[] }>();
    const flushChaptersMeta = useTestStore.getState().flushChaptersMeta;
    const unexpected = vi.fn(async () => ({ ok: true }));
    try {
      useTestStore.setState({
        currentProject: { name: 'A', path: '/a', type: 'novel' },
        hasDirtyFiles: () => true,
        saveAllOpenFiles: () => oldFileSave.promise,
        flushChaptersMeta: unexpected,
      } as any);
      const flushing = useTestStore.getState().flushDirty();
      useTestStore.setState({ currentProject: { name: 'B', path: '/b', type: 'novel' } });
      useTestStore.setState({ chaptersMetaPending: true });
      oldFileSave.resolve({ failed: [] });
      expect(await flushing).toMatchObject({ error: 'project changed during save' });
      expect(unexpected).not.toHaveBeenCalled();
    } finally {
      useTestStore.setState({ flushChaptersMeta });
    }
  });

  it('旧章节写入等待期间的新编辑会在其后另存，不被旧成功确认', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    const first = deferred<{ ok: boolean }>();
    const sync = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ ok: true });
    (window as any).closureDesktop.project.syncChaptersMeta = sync;
    useTestStore.setState({
      currentProject: { name: 'A', path: '/a', type: 'novel' },
      hasDirtyFiles: () => false,
    } as any);
    useTestStore
      .getState()
      .setNovelChapters([{ id: 'one', title: 'Old', sortOrder: 0, status: 'draft', sections: [] }]);
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    useTestStore
      .getState()
      .setNovelChapters([{ id: 'one', title: 'New', sortOrder: 0, status: 'draft', sections: [] }]);
    first.resolve({ ok: true });
    await flushMicrotasks();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync.mock.calls[1][1][0].title).toBe('New');
    expect(useTestStore.getState().chaptersMetaPending).toBe(false);
  });

  // R5 复审：flushDirty 的并发入口（自动保存防抖、失焦、手动保存、关闭/切换、重试、
  // 章节编辑 queueSave）共享同一次 scope 内在途尝试；在途新编辑由补写轮收敛，而不是
  // 被判成用户可见的保存失败。
  it('并发 flushDirty 共享一次保存尝试，在途新编辑由补写轮收敛落盘', async () => {
    (window as any).closureDesktop.project.loadProjectDocument = undefined;
    const fileGate = deferred<{ failed: string[] }>();
    let fileDirty = true;
    const saveAllOpenFiles = vi.fn(() => fileGate.promise);
    const sync = vi.fn(async () => ({ ok: true }));
    (window as any).closureDesktop.project.syncChaptersMeta = sync;
    const setSaveStatus = vi.fn();
    const setLastSavedAt = vi.fn();
    useTestStore.setState({
      currentProject: { name: 'A', path: '/a', type: 'novel' },
      hasDirtyFiles: () => fileDirty,
      saveAllOpenFiles,
      setSaveStatus,
      setLastSavedAt,
    } as any);

    const first = useTestStore.getState().flushDirty();
    const second = useTestStore.getState().flushDirty();
    // 手动保存与章节编辑并发：编辑落在文件保存在途期间。
    useTestStore
      .getState()
      .setNovelChapters([{ id: 'one', title: 'New', sortOrder: 0, status: 'draft', sections: [] }]);
    fileDirty = false;
    fileGate.resolve({ failed: [] });

    expect(await first).toEqual({ failed: [] });
    expect(await second).toEqual({ failed: [] });
    // 单飞：两个并发调用只产生一次共享保存尝试，不重复 IPC。
    expect(saveAllOpenFiles).toHaveBeenCalledTimes(1);
    // 补写轮把在途新编辑收敛保存——旧实现此处会返回「new edits pending」假失败。
    expect(sync).toHaveBeenCalledTimes(1);
    expect(setSaveStatus).toHaveBeenLastCalledWith('saved');
    expect(setLastSavedAt).toHaveBeenCalledTimes(1);
    expect(useTestStore.getState().chaptersMetaPending).toBe(false);
  });

  // R5 复审外部写竞态：UI 待存快照携带「已见章 id」（baseChapterIds）给 shell——
  // 工具在快照之后新增的章由 shell 在锁内合回，不被过期快照静默抹掉；shell 合回的
  // 章会并入渲染端「已见」集，下一轮不再重复判定为外部新增。
  it('章节待存写入携带已见章 id，shell 合回章并入已见集', async () => {
    const diskDoc = {
      meta: { name: 'Novel' },
      novel: {
        chapters: [
          {
            id: 'one',
            title: 'One',
            sort_order: 0,
            status: 'draft',
            sections: [
              { id: 'one_main', sort_order: 0, content_file: 'chapters/one.md', word_count: 2 },
            ],
          },
        ],
      },
    };
    (window as any).closureDesktop.project.loadProjectDocument = vi.fn(async () =>
      structuredClone(diskDoc),
    );
    (window as any).closureDesktop.fs.readDirectory = vi.fn(async () => [
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [{ name: 'one.md', path: '/chapters/one.md', isDir: false }],
      },
    ]);
    (window as any).closureDesktop.fs.readFile = vi.fn(async () => '# One\nText');
    const sync = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, mergedChapterIds: ['two'] })
      .mockResolvedValue({ ok: true });
    (window as any).closureDesktop.project.syncChaptersMeta = sync;

    await useTestStore.getState().openProject({ name: 'Novel', path: '/race', type: 'novel' });
    await flushMicrotasks();
    // 水合收敛（派生 == stored）：不产生写入，UI 的「已见」集 = {one}。
    expect(sync).not.toHaveBeenCalled();
    const section = { id: 'one_main', sortOrder: 0, contentFile: 'chapters/one.md', wordCount: 2 };
    // 用户编辑 one（待存）。
    useTestStore
      .getState()
      .setNovelChapters([
        { id: 'one', title: 'One renamed', sortOrder: 0, status: 'draft', sections: [section] },
      ]);
    await flushMicrotasks();

    // 第一次写入：payload 只含用户编辑；baseChapterIds = 已见集 {one}。
    expect(sync).toHaveBeenCalledTimes(1);
    const [calledPath, payload, baseIds] = sync.mock.calls[0];
    expect(calledPath).toBe('/race');
    expect(payload).toEqual([expect.objectContaining({ id: 'one', title: 'One renamed' })]);
    expect([...baseIds].sort()).toEqual(['one']);
    expect(useTestStore.getState().chaptersMetaPending).toBe(false);

    // shell 合回了工具新增章 two → 已见集扩为 {one, two}；第二次编辑不再把它当外部新增。
    useTestStore
      .getState()
      .setNovelChapters([
        { id: 'one', title: 'Again', sortOrder: 0, status: 'draft', sections: [section] },
      ]);
    await flushMicrotasks();
    expect(sync).toHaveBeenCalledTimes(2);
    const [, , baseIds2] = sync.mock.calls[1];
    expect([...baseIds2].sort()).toEqual(['one', 'two']);
  });

  // Migrated from wave1ShellChromeFixes.test.tsx (P0-4): Tier C 00000 showcase sandbox exclusion & self-healing.
  it('recentProjectsSlice filters and self-heals showcase 00000 entries', () => {
    localStorage.setItem(
      'closure_recent_projects',
      JSON.stringify([
        { name: 'Showcase', path: '/showcase', projectId: '00000', isSandboxShowcase: true },
        { name: 'My Novel', path: '/novels/my-novel', projectId: 'novel-1' },
      ]),
    );
    const store = create<RecentProjectsSlice>()(createRecentProjectsSlice);
    expect(store.getState().recentProjects.map((p) => p.projectId)).toEqual(['novel-1']);
    const persisted = JSON.parse(localStorage.getItem('closure_recent_projects') || '[]');
    expect(persisted.map((p: { projectId?: string }) => p.projectId)).toEqual(['novel-1']);

    store.getState().addRecentProject({
      name: 'Showcase',
      path: '/showcase-2',
      projectId: '00000',
      isSandboxShowcase: true,
    });
    expect(store.getState().recentProjects).toHaveLength(1);

    store.getState().replaceRecentProjects([
      { name: 'Showcase', path: '/showcase-3', projectId: '00000' },
      { name: 'Second Book', path: '/novels/second', projectId: 'novel-2' },
    ]);
    expect(store.getState().recentProjects.map((p) => p.projectId)).toEqual(['novel-2']);
  });
});
