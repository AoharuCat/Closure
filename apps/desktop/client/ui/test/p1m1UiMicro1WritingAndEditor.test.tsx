import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { create } from 'zustand';

const agentMocks = vi.hoisted(() => ({
  chapterDerivationStatus: vi.fn(async () => ({ chapters: [] })),
  reExtractChapter: vi.fn(async () => ({ ok: true })),
}));

const cocreationMocks = vi.hoisted(() => ({
  hasSteeringAndOverlayBridge: vi.fn(() => true),
  getProposalOverlay: vi.fn(),
  decideProposalOverlay: vi.fn(),
}));

vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/agent')>();
  return { ...actual, ...agentMocks };
});
vi.mock('../src/shared/api/cocreationKernel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/cocreationKernel')>();
  return { ...actual, ...cocreationMocks };
});

import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import {
  flushPendingEditorContent,
  registerEditorContentFlush,
} from '../src/shared/store/editorContentFlush';
import { createFileTabsSlice, type FileTabsSlice } from '../src/shared/store/fileTabsSlice';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import { createAutoSaveSlice, type AutoSaveSlice } from '../src/shared/store/autoSaveSlice';
import {
  createChapterDerivationSlice,
  type ChapterDerivationSlice,
} from '../src/shared/store/chapterDerivationSlice';
import {
  deriveChaptersFromDisk,
  mergeReconciledAndStoredChapters,
} from '../src/shared/store/chapterDiskDerivation';
import { flushAndSaveTargetTab } from '../src/features/cocreation/DrawVariantsModal';
import { CodeEditor } from '../src/features/editor/file-editor/CodeEditor';
import { EditorStatusBar } from '../src/features/editor/file-editor/EditorStatusBar';
import { useAutoSave } from '../src/shared/hooks/useAutoSave';
import { countMarkup } from '../src/shared/utils/wordCount';
import { buildLocalAuditRescueResult } from '../src/features/writing/AuditRescueDrawer';
import { useChapterAlignedReference } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type CombinedSaveStore = FileTabsSlice &
  ProjectSlice &
  AutoSaveSlice & {
    refreshStaleChapters: ReturnType<typeof vi.fn>;
    chaptersMetaPending: boolean;
    flushChaptersMeta: ReturnType<typeof vi.fn>;
  };

describe('P1M1 UI Micro Batch 1 — Writing & Editor fixes (#9-#15)', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(origAppState, true);
    (window as any).closureDesktop = {
      fs: {
        writeFile: vi.fn(async () => true),
        readFile: vi.fn(async () => ''),
        readDirectory: vi.fn(async () => []),
        createEntry: vi.fn(async () => true),
      },
      project: {
        loadProjectDocument: vi.fn(async () => null),
        reconcileChaptersMeta: undefined,
      },
      chapter: {
        chapterDerivationStatus: agentMocks.chapterDerivationStatus,
        reExtractChapter: agentMocks.reExtractChapter,
      },
    };
    _seedI18nMessagesForTest('zh-CN', {
      modelRoles: { saveFailedRestored: '保存失败，已恢复' },
      writing: {
        staleLeave: { syncFailed: '同步失败' },
        derivation: {
          done: '重提取完成',
          failed: '重提取失败：{reason}',
          landed: '已落盘：{fields}',
        },
        editorStatus: {
          toggleDetails: '切换详情',
          words: '{chars} 字',
          wordsWithGoal: '{chars} / {goal} 字',
          totalChars: '{totalChars} 字符',
          lines: '{lines} 行',
          paragraphs: '{paragraphs} 段',
          readingTime: '{min} 分钟',
        },
      },
      cocreation: {
        common: { actionFailed: '操作失败', refresh: '刷新' },
        overlay: {
          title: '待确认提案',
          selectedCounter: '{selected}/{total}',
          conflictTitle: '{count} 冲突',
          conflictKind: { 'cas-hash-drift': '磁盘变更冲突' },
          itemStatus: {
            pending: '待处理',
            accepted: '已勾选',
            rejected: '已取消',
            conflict_blocked: '冲突阻塞',
            applied: '已应用',
            rolled_back: '已回滚',
          },
          acceptAll: '全选',
          rejectAll: '全不选',
          applySelected: '应用 ({count})',
          toast: {
            committed: '已应用 {count}',
            selectedAll: '已全选',
            rejectedAll: '已取消',
            rolledBack: '已回滚 {count}',
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(origAppState, true);
  });

  it('[#9 D3 #1 UI] flushAndSaveTargetTab flushes pending editor buffer, saves dirty tab, and refuses when save fails', async () => {
    const saveFile = vi.fn(async (p: string) => {
      useAppStore.setState((s) => ({
        openFiles: s.openFiles.map((f) => (f.path === p ? { ...f, savedContent: f.content } : f)),
      }));
      return true;
    });
    useAppStore.setState({
      openFiles: [
        {
          id: 't1',
          path: '/book/chapters/ch1.md',
          name: 'ch1.md',
          kind: 'text',
          content: 'old',
          savedContent: 'old',
        },
      ],
      saveFile,
    } as any);

    const unregister = registerEditorContentFlush(() => {
      useAppStore.setState((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.path === '/book/chapters/ch1.md' ? { ...f, content: 'flushed edit' } : f,
        ),
      }));
    });
    try {
      const res = await flushAndSaveTargetTab('/book/chapters/ch1.md');
      expect(res).toEqual({ ok: true, latestContent: 'flushed edit' });
      expect(saveFile).toHaveBeenCalledWith('/book/chapters/ch1.md');
    } finally {
      unregister();
    }

    // Failing save must return ok: false
    const failSave = vi.fn(async () => false);
    useAppStore.setState({
      openFiles: [
        {
          id: 't1',
          path: '/book/chapters/ch1.md',
          name: 'ch1.md',
          kind: 'text',
          content: 'unsaved',
          savedContent: 'old',
        },
      ],
      saveFile: failSave,
    } as any);
    const failed = await flushAndSaveTargetTab('/book/chapters/ch1.md');
    expect(failed.ok).toBe(false);
  });

  it('[#10 D3 #2] stillDirty typing during write does not fail saveAllOpenFiles, converges flushDirty & confirmBulkClose, and triggers refreshStaleChapters', async () => {
    const refreshStaleChapters = vi.fn(async () => []);
    const store = create<CombinedSaveStore>()((...a) => ({
      ...createFileTabsSlice(...(a as any)),
      ...createProjectSlice(...(a as any)),
      ...createAutoSaveSlice(...(a as any)),
      refreshStaleChapters,
      chaptersMetaPending: false,
      flushChaptersMeta: vi.fn(async () => ({ ok: true })),
    }));

    const firstWrite = deferred<boolean>();
    const writeFile = vi
      .fn()
      .mockImplementationOnce(() => firstWrite.promise)
      .mockResolvedValue(true);
    (window as any).closureDesktop.fs.writeFile = writeFile;

    store.setState({ currentProject: { name: 'Book', path: '/book', type: 'novel' } });
    store.getState().openFile('/book/chapters/ch1.md', 'ch1.md', 'v0');
    store.getState().updateFileContent('/book/chapters/ch1.md', 'v1');

    // Start flushDirty; user types v2 while v1 is writing
    const flushing = store.getState().flushDirty();
    store.getState().updateFileContent('/book/chapters/ch1.md', 'v2');
    firstWrite.resolve(true);

    const flushRes = await flushing;
    expect(flushRes).toEqual({ failed: [] });
    expect(store.getState().saveStatus).toBe('saved');
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile).toHaveBeenNthCalledWith(1, '/book/chapters/ch1.md', 'v1', 'v0');
    expect(writeFile).toHaveBeenNthCalledWith(2, '/book/chapters/ch1.md', 'v2', 'v1');
    expect(refreshStaleChapters).toHaveBeenCalledTimes(2);
    expect(store.getState().hasDirtyFiles()).toBe(false);

    // confirmBulkClose(true) also converges when typing occurs during save
    const bulkFirst = deferred<boolean>();
    writeFile.mockReset();
    writeFile.mockImplementationOnce(() => bulkFirst.promise).mockResolvedValue(true);
    store.getState().updateFileContent('/book/chapters/ch1.md', 'v3');
    store.getState().closeAllFiles();
    const bulkClosing = store.getState().confirmBulkClose(true);
    store.getState().updateFileContent('/book/chapters/ch1.md', 'v4');
    bulkFirst.resolve(true);
    await bulkClosing;
    expect(store.getState().openFiles).toHaveLength(0);
    expect(store.getState().pendingBulkClose).toBeNull();
  });

  it('[#11 D3 #3] mergeReconciledAndStoredChapters prefers reconciled item.title over stale existing title', () => {
    const merged = mergeReconciledAndStoredChapters(
      [
        {
          id: 'ch1',
          title: '第一章 新名',
          sortOrder: 0,
          status: 'draft',
          sections: [
            { id: 'ch1_main', sortOrder: 0, contentFile: 'chapters/ch1.md', wordCount: 120 },
          ],
        },
      ],
      [
        {
          id: 'ch1',
          title: '第一章 旧名',
          sortOrder: 0,
          status: 'draft',
          sections: [
            { id: 'ch1_main', sortOrder: 0, contentFile: 'chapters/ch1.md', wordCount: 100 },
          ],
        },
      ],
    );
    expect(merged[0]?.title).toBe('第一章 新名');
  });

  it('[#12 D3 #4] CodeEditor syncs external content changes without savedContent change and does not resurrect discarded drafts on flush/unmount', () => {
    const updateFileContent = vi.fn();
    useAppStore.setState({
      updateFileContent,
      updateFileViewport: vi.fn(),
      clearFileReveal: vi.fn(),
      spellCheck: false,
      findRequest: null,
    } as any);

    const baseFile = {
      id: 'f1',
      path: '/book/chapters/ch1.md',
      name: 'ch1.md',
      kind: 'text' as const,
      content: 'dirty draft',
      savedContent: 'clean saved',
    };
    const { rerender, unmount } = render(<CodeEditor file={baseFile} />);
    const textarea = document.querySelector('textarea.code-editor-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('dirty draft');

    // Discard unsaved edits (only file.content changes back to savedContent; savedContent unchanged)
    rerender(<CodeEditor file={{ ...baseFile, content: 'clean saved' }} />);
    expect(textarea.value).toBe('clean saved');

    // Flushing & unmounting with no pending debounce timer must NOT write stale buffer back
    updateFileContent.mockClear();
    flushPendingEditorContent();
    unmount();
    expect(updateFileContent).not.toHaveBeenCalled();
  });

  it('[#13 D3 #5] chapterDerivationSlice flushes & saves dirty chapter tab before resolveStaleLeavePrompt(sync) and syncAllStaleChapters', async () => {
    const callOrder: string[] = [];
    const saveFile = vi.fn(async (p: string) => {
      callOrder.push(`save:${p}`);
      store.setState((s: any) => ({
        openFiles: s.openFiles.map((f: any) =>
          f.path === p ? { ...f, savedContent: f.content } : f,
        ),
      }));
      return true;
    });
    agentMocks.reExtractChapter.mockImplementation(async ({ chapterId }: { chapterId: string }) => {
      callOrder.push(`reExtract:${chapterId}`);
      return { ok: true };
    });

    const store = create<ChapterDerivationSlice & any>()((...a) => ({
      currentProject: { path: '/book' },
      resolvedLocale: 'zh-CN',
      agentSessionId: 's1',
      novelChapters: [{ id: 'ch1', title: 'Ch 1', sections: [{ contentFile: 'chapters/ch1.md' }] }],
      openFiles: [
        {
          id: 't1',
          path: '/book/chapters/ch1.md',
          kind: 'text',
          content: 'edited',
          savedContent: 'disk-old',
        },
      ],
      saveFile,
      switchAgentSession: vi.fn(),
      ...createChapterDerivationSlice(...(a as any)),
    }));

    const onProceed = vi.fn();
    store.setState({
      pendingStaleLeavePrompt: {
        chapterId: 'ch1',
        chapterTitle: 'Ch 1',
        projectPath: '/book',
        onProceed,
      },
    });

    await store.getState().resolveStaleLeavePrompt('sync');
    expect(callOrder).toEqual(['save:/book/chapters/ch1.md', 'reExtract:ch1']);
    expect(onProceed).toHaveBeenCalledTimes(1);

    // Also verify syncAllStaleChapters
    callOrder.length = 0;
    store.setState({
      staleChapters: [{ chapterId: 'ch1', title: 'Ch 1' }],
      openFiles: [
        {
          id: 't1',
          path: '/book/chapters/ch1.md',
          kind: 'text',
          content: 'edited-2',
          savedContent: 'edited',
        },
      ],
    });
    await store.getState().syncAllStaleChapters();
    expect(callOrder).toEqual(['save:/book/chapters/ch1.md', 'reExtract:ch1']);
  });

  it('[#15 D3 #11 UI / #12 / #13] unified wordCount/EditorStatusBar strips frontmatter & preserves <...> prose; AuditRescue skips frontmatter; useChapterAlignedReference rolls back on write failure', async () => {
    // #11 UI: Frontmatter stripped, <...> preserved, English counted as words (not chars)
    const sample =
      '---\norder: 1\ntitle: Metadata Should Not Count\n---\n\nHello world <系统提示：升级>';
    const stats = countMarkup(sample);
    // "Hello" (1) + "world" (1) + "系 统 提 示 升 级" (6 CJK) = 8 words
    expect(stats.words).toBe(8);

    useAppStore.setState({ resolvedLocale: 'zh-CN', showWordCount: true, wordCountGoal: 0 });
    render(<EditorStatusBar content={sample} fileType="Markdown" />);
    expect(screen.getByRole('button', { name: '切换详情' }).textContent).toContain('8 字');

    // chapterDiskDerivation fallback uses countManuscriptWords (strips frontmatter)
    (window as any).closureDesktop.fs.readDirectory = vi.fn(async () => [
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [{ name: 'ch1.md', path: '/chapters/ch1.md', isDir: false }],
      },
    ]);
    (window as any).closureDesktop.fs.readFile = vi.fn(async () => sample);
    const derived = await deriveChaptersFromDisk('/book');
    expect(derived[0]?.sections[0]?.wordCount).toBe(8);

    // #12: AuditRescue skips leading YAML frontmatter even if redline keywords appear in frontmatter
    const fmDoc =
      '---\ntitle: 血腥屠杀标题\nsanitized_fact_summary: 血腥屠杀摘要\n---\n\n# 正文章节\n\n晴空万里，微风拂面。';
    const rescue = buildLocalAuditRescueResult({
      chapterId: 'ch1',
      manuscriptText: fmDoc,
      platformRejectionReason: '命中禁词：血腥屠杀',
      extraKeywordsInput: '血腥屠杀',
      strictnessLevel: 'strict_jjwxc_like',
      allowAdultTrack: false,
    });
    expect(rescue.anchors).toHaveLength(0);

    // #13: useChapterAlignedReference rolls back state & localStorage & shows toast on writeFile failure, and passes { persist: false }
    const setNovelChapters = vi.fn();
    const ch1 = {
      id: 'ch1',
      title: 'Ch 1',
      sortOrder: 0,
      status: 'draft' as const,
      sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch1.md' }],
    };
    (window as any).closureDesktop.fs.readDirectory = vi.fn(async () => []);
    (window as any).closureDesktop.fs.readFile = vi.fn(async () => '{}');
    (window as any).closureDesktop.fs.writeFile = vi.fn(async () => false);
    useAppStore.setState({
      currentProject: { name: 'Book', path: '/book', type: 'novel' },
      resolvedLocale: 'zh-CN',
      novelChapters: [ch1],
      creativeFields: {},
    } as any);
    await new Promise((r) => setTimeout(r, 0));
    useAppStore.setState({ setNovelChapters } as any);

    const { result } = renderHook(() =>
      useChapterAlignedReference({
        activeChapter: ch1,
        manuscriptPath: '/book/chapters/ch1.md',
        manuscriptTextOverride: '正文',
        enabled: false,
      }),
    );
    await act(async () => {
      await result.current.updateChapterOverrides({ pinnedCardIds: ['card-1'] });
    });

    // Both optimistic update and rollback pass { persist: false }
    expect(setNovelChapters).toHaveBeenCalledTimes(2);
    for (const call of setNovelChapters.mock.calls) {
      expect(call[1]).toEqual({ persist: false });
    }
    expect(result.current.chapterOverrides.pinnedCardIds).toBeUndefined();
    expect(JSON.stringify(localStorage)).not.toContain('card-1');
    expect(useToastStore.getState().toasts.some((toast) => toast.level === 'error')).toBe(true);
  });

  it('[#15 P2 review] useChapterAlignedReference rollback is scoped to activeProjectPath and patches only activeChapter.id', async () => {
    const writeGate = deferred<boolean>();
    const chA1 = {
      id: 'ch-a1',
      title: 'A1',
      sortOrder: 0,
      status: 'draft' as const,
      sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-a1.md' }],
    };
    const chA2 = {
      id: 'ch-a2',
      title: 'A2',
      sortOrder: 1,
      status: 'draft' as const,
      sections: [{ id: 's2', sortOrder: 0, contentFile: 'chapters/ch-a2.md' }],
    };
    const chB1 = {
      id: 'ch-b1',
      title: 'B1',
      sortOrder: 0,
      status: 'draft' as const,
      sections: [{ id: 'sb1', sortOrder: 0, contentFile: 'chapters/ch-b1.md' }],
    };
    (window as any).closureDesktop.fs.readDirectory = vi.fn(async () => []);
    (window as any).closureDesktop.fs.readFile = vi.fn(async () => '{}');
    (window as any).closureDesktop.fs.writeFile = vi.fn(() => writeGate.promise);

    useAppStore.setState({
      currentProject: { name: 'Book A', path: '/book-a', type: 'novel' },
      resolvedLocale: 'zh-CN',
      creativeFields: {},
    } as any);
    await new Promise((r) => setTimeout(r, 0));
    useAppStore.setState({ novelChapters: [chA1, chA2] } as any);

    // Case 1: project switches while writeFile is in flight -> failed write must NOT clobber Book B's chapters
    const { result } = renderHook(() =>
      useChapterAlignedReference({
        activeChapter: chA1,
        manuscriptPath: '/book-a/chapters/ch-a1.md',
        manuscriptTextOverride: '正文',
        enabled: false,
      }),
    );
    const inFlight = result.current.updateChapterOverrides({ pinnedCardIds: ['card-a'] });
    await new Promise((r) => setTimeout(r, 0));
    useAppStore.setState({
      currentProject: { name: 'Book B', path: '/book-b', type: 'novel' },
    } as any);
    await new Promise((r) => setTimeout(r, 0));
    useAppStore.setState({ novelChapters: [chB1] } as any);
    useToastStore.setState({ toasts: [] });
    writeGate.resolve(false);
    await act(async () => {
      await inFlight;
    });
    expect(useAppStore.getState().novelChapters.map((c) => c.id)).toEqual(['ch-b1']);
    expect(useToastStore.getState().toasts).toHaveLength(0);

    // Case 2: same project, another chapter changes while writeFile is in flight -> rollback only touches activeChapter.id
    const writeGate2 = deferred<boolean>();
    (window as any).closureDesktop.fs.writeFile = vi.fn(() => writeGate2.promise);
    useAppStore.setState({
      currentProject: { name: 'Book A', path: '/book-a', type: 'novel' },
    } as any);
    await new Promise((r) => setTimeout(r, 0));
    useAppStore.setState({ novelChapters: [chA1, chA2] } as any);
    const { result: res2 } = renderHook(() =>
      useChapterAlignedReference({
        activeChapter: chA1,
        manuscriptPath: '/book-a/chapters/ch-a1.md',
        manuscriptTextOverride: '正文',
        enabled: false,
      }),
    );
    const inFlight2 = res2.current.updateChapterOverrides({ pinnedCardIds: ['card-a2'] });
    await new Promise((r) => setTimeout(r, 0));
    // Simulate concurrent rename of sibling chapter ch-a2
    useAppStore.setState((s) => ({
      novelChapters: s.novelChapters.map((c) =>
        c.id === 'ch-a2' ? { ...c, title: 'A2 Renamed' } : c,
      ),
    }));
    writeGate2.resolve(false);
    await act(async () => {
      await inFlight2;
    });
    const finalChapters = useAppStore.getState().novelChapters as any[];
    expect(finalChapters.find((c) => c.id === 'ch-a1')?.ruleOverrides).toBeUndefined();
    expect(finalChapters.find((c) => c.id === 'ch-a2')?.title).toBe('A2 Renamed');
  });

  it('[#10 D3 #2] useAutoSave refreshes wordCount when flushDirty reports non-IO new edits pending', async () => {
    vi.useFakeTimers();
    try {
      const flushDirty = vi.fn(async () => ({ failed: [], error: 'new edits pending' }));
      const refreshWordCount = vi.fn(async () => {});
      useAppStore.setState({
        currentProject: { name: 'Book', path: '/book', type: 'novel' },
        autoSaveEnabled: true,
        autoSaveInterval: 100,
        openFiles: [
          {
            id: 't1',
            path: '/book/chapters/ch1.md',
            name: 'ch1.md',
            kind: 'text',
            content: 'draft',
            savedContent: 'old',
          },
        ],
        flushDirty,
        refreshWordCount,
      } as any);

      function Harness() {
        useAutoSave();
        return null;
      }
      render(<Harness />);
      await act(async () => {
        useAppStore.setState((s) => ({
          openFiles: s.openFiles.map((f) => ({ ...f, content: 'draft-2' })),
        }));
      });
      await act(async () => {
        vi.advanceTimersByTime(200);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(flushDirty).toHaveBeenCalledTimes(1);
      expect(refreshWordCount).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
