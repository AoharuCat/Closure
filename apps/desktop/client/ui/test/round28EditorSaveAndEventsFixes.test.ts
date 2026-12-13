// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWriting } from '../src/features/editor/openWriting';
import { resolveToolEventFilePath, useToolEvents } from '../src/shared/hooks/useToolEvents';
import { useAppStore } from '../src/shared/store/appStore';
import {
  resolveNovelCrossChapterContext,
  type NovelChapterMeta,
  type StoryMemoryEntry,
} from '../src/shared/store/novelChapterSlice';
import {
  isChapterEffectiveInternalUnlocked,
  resolveEffectiveAuditChapterInfo,
  resolveReferenceDualTrackFlags,
} from '../src/features/writing/referenceDrawer/useChapterAlignedReference';

function ToolEventsHarness() {
  useToolEvents();
  return null;
}

function makeChapter(
  overrides: Partial<NovelChapterMeta> & { id: string; title: string; sortOrder: number },
): NovelChapterMeta {
  return {
    status: 'draft',
    sections: [
      { id: `${overrides.id}-sec-1`, sortOrder: 0, contentFile: `chapters/${overrides.id}.md` },
    ],
    ...overrides,
  };
}

describe('Round 28 (P1C24) UI 编辑器新建章保存 CAS、外部文件变更对账与双轨预览修复', () => {
  let emitToolEvent: ((event: { type: string; [key: string]: unknown }) => void) | null = null;

  beforeEach(() => {
    localStorage.clear();
    emitToolEvent = null;
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'Book', path: 'C:/proj', type: 'novel' },
      novelChapters: [],
      openFiles: [],
      activeFilePath: null,
      recentlyClosed: [],
      pinnedPaths: new Set(),
      activePage: 'outline',
      mainView: 'page',
      writingChapterId: null,
    } as any);
    (window as any).closureDesktop = {
      agent: {
        onToolEvent: vi.fn(
          (callback: (event: { type: string; [key: string]: unknown }) => void) => {
            emitToolEvent = callback;
            return vi.fn();
          },
        ),
      },
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => true),
        wordCount: vi.fn(async () => 0),
        readDirectory: vi.fn(async () => []),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('Micro P1-1: 未落盘新建/分叉章 openWriting -> CAS expected=null 首次建盘与后续常规 CAS', () => {
    it('readFile 返回 null 时标记 diskAbsent=true，首次保存传 expected=null 并清除 diskAbsent，后续走常规 CAS', async () => {
      const ch = makeChapter({
        id: '第12.5章',
        title: '间章',
        sortOrder: 0,
        chapterKind: 'interlude_bonus',
      });
      useAppStore.setState({ novelChapters: [ch] } as any);

      const writeFile = vi.fn(async () => true);
      const readFile = vi.fn(async () => null);
      (window as any).closureDesktop.fs.readFile = readFile;
      (window as any).closureDesktop.fs.writeFile = writeFile;

      await openWriting(ch);

      const expectedPath = 'C:/proj/chapters/第12.5章.md';
      const opened = useAppStore.getState().openFiles.find((f) => f.path === expectedPath);
      expect(opened).toBeDefined();
      expect(opened?.diskAbsent).toBe(true);
      expect(opened?.content).toBe('');
      expect(opened?.savedContent).toBe('');

      useAppStore.getState().updateFileContent(expectedPath, '# 第12.5章\n\n首次落盘正文');
      const firstOk = await useAppStore.getState().saveFile(expectedPath);
      expect(firstOk).toBe(true);
      expect(writeFile).toHaveBeenNthCalledWith(
        1,
        expectedPath,
        '# 第12.5章\n\n首次落盘正文',
        null,
      );

      const afterFirst = useAppStore.getState().openFiles.find((f) => f.path === expectedPath);
      expect(afterFirst?.diskAbsent).toBe(false);
      expect(afterFirst?.savedContent).toBe('# 第12.5章\n\n首次落盘正文');
      expect(useAppStore.getState().hasDirtyFiles()).toBe(false);

      // 后续保存应走常规 CAS（expected = 上次 savedContent），不再传 null
      useAppStore.getState().updateFileContent(expectedPath, '# 第12.5章\n\n二次修订正文');
      const secondOk = await useAppStore.getState().saveFile(expectedPath);
      expect(secondOk).toBe(true);
      expect(writeFile).toHaveBeenNthCalledWith(
        2,
        expectedPath,
        '# 第12.5章\n\n二次修订正文',
        '# 第12.5章\n\n首次落盘正文',
      );
    });

    it('首次建盘写入失败（如外部已抢先创建）时保留 diskAbsent=true，不误清状态', async () => {
      const ch = makeChapter({ id: 'ch-new', title: '新章', sortOrder: 0 });
      useAppStore.setState({ novelChapters: [ch] } as any);
      (window as any).closureDesktop.fs.readFile = vi.fn(async () => null);
      (window as any).closureDesktop.fs.writeFile = vi.fn(async () => false);

      await openWriting(ch);
      const expectedPath = 'C:/proj/chapters/ch-new.md';
      useAppStore.getState().updateFileContent(expectedPath, '草稿');

      const ok = await useAppStore.getState().saveFile(expectedPath);
      expect(ok).toBe(false);
      expect((window as any).closureDesktop.fs.writeFile).toHaveBeenCalledWith(
        expectedPath,
        '草稿',
        null,
      );
      const tab = useAppStore.getState().openFiles.find((f) => f.path === expectedPath);
      expect(tab?.diskAbsent).toBe(true);
      expect(tab?.savedContent).toBe('');
    });

    it('已存在空文件（readFile 返回空字符串而非 null）不置 diskAbsent，首次保存走普通 CAS ""', async () => {
      const ch = makeChapter({ id: 'ch-empty', title: '空章', sortOrder: 0 });
      useAppStore.setState({ novelChapters: [ch] } as any);
      (window as any).closureDesktop.fs.readFile = vi.fn(async () => '');
      const writeFile = vi.fn(async () => true);
      (window as any).closureDesktop.fs.writeFile = writeFile;

      await openWriting(ch);
      const expectedPath = 'C:/proj/chapters/ch-empty.md';
      const tab = useAppStore.getState().openFiles.find((f) => f.path === expectedPath);
      expect(tab?.diskAbsent).toBeUndefined();

      useAppStore.getState().updateFileContent(expectedPath, '内容');
      expect(await useAppStore.getState().saveFile(expectedPath)).toBe(true);
      expect(writeFile).toHaveBeenCalledWith(expectedPath, '内容', '');
    });

    it('未落盘标签被外部创建并经 reconcileExternalFile 对账后清除 diskAbsent', async () => {
      const expectedPath = 'C:/proj/chapters/ch-ext.md';
      useAppStore
        .getState()
        .openFile(expectedPath, 'ch-ext.md', '', { activate: false, diskAbsent: true });
      useAppStore.getState().reconcileExternalFile(expectedPath, '外部写入内容', '');

      const tab = useAppStore.getState().openFiles.find((f) => f.path === expectedPath);
      expect(tab?.diskAbsent).toBe(false);
      expect(tab?.content).toBe('外部写入内容');
      expect(tab?.savedContent).toBe('外部写入内容');

      useAppStore.getState().updateFileContent(expectedPath, '基于外部内容修改');
      expect(await useAppStore.getState().saveFile(expectedPath)).toBe(true);
      expect((window as any).closureDesktop.fs.writeFile).toHaveBeenCalledWith(
        expectedPath,
        '基于外部内容修改',
        '外部写入内容',
      );
    });
  });

  describe('Micro P1-2: useToolEvents file:changed 路径规范化与跨形态大小写兼容对账', () => {
    it('resolveToolEventFilePath 正确规范化前导斜杠相对路径、Windows/UNC 绝对路径与同根 POSIX 绝对路径', () => {
      expect(resolveToolEventFilePath('C:\\proj\\', '/chapters/ch01.md')).toBe(
        'C:/proj/chapters/ch01.md',
      );
      expect(resolveToolEventFilePath('C:/proj', '/settings/style.md')).toBe(
        'C:/proj/settings/style.md',
      );
      expect(resolveToolEventFilePath('C:\\proj', 'C:\\proj\\foo.md')).toBe('C:/proj/foo.md');
      expect(resolveToolEventFilePath('C:\\proj', 'c:\\PROJ\\\\chapters\\ch01.md')).toBe(
        'c:/PROJ/chapters/ch01.md',
      );
      expect(resolveToolEventFilePath('\\\\srv\\share\\proj', '\\\\srv\\share\\proj\\foo.md')).toBe(
        '//srv/share/proj/foo.md',
      );
      expect(resolveToolEventFilePath('/Users/me/book/', '/Users/me/book//chapters/ch01.md')).toBe(
        '/Users/me/book/chapters/ch01.md',
      );
      expect(resolveToolEventFilePath('/p', '/chapters/ch01.md')).toBe('/p/chapters/ch01.md');
      expect(resolveToolEventFilePath('/p', '/p2/a.md')).toBe('/p/p2/a.md');
    });

    it('精确命中前导斜杠 /chapters/ch01.md、/settings/style.md 与 Windows 绝对路径/盘符大小写差异并触发对账', async () => {
      const diskContents: Record<string, string> = {
        'C:/proj/chapters/ch01.md': '外部更新的 ch01',
        'C:/proj/settings/style.md': '外部更新的 style',
        'C:/proj/foo.md': '外部更新的 foo',
      };
      const readFile = vi.fn(async (p: string) => diskContents[p] ?? null);
      (window as any).closureDesktop.fs.readFile = readFile;

      useAppStore.getState().openFile('C:/proj/chapters/ch01.md', 'ch01.md', 'old ch01');
      useAppStore.getState().openFile('C:/proj/settings/style.md', 'style.md', 'old style');
      useAppStore.getState().openFile('C:/proj/foo.md', 'foo.md', 'old foo');
      // 让 foo.md 带有未保存编辑，验证冲突检测也会被绝对路径+大小写差异准确触发
      useAppStore.getState().updateFileContent('C:/proj/foo.md', 'local dirty foo');

      render(createElement(ToolEventsHarness));

      act(() => {
        // 1. projectWatcher 形态：恒带前导斜杠 + 盘符大小写/尾斜杠差异
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: 'c:\\PROJ\\',
          paths: ['/chapters/ch01.md'],
        });
        // 2. deconIpc 形态：'/settings/style.md'
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: 'C:/proj',
          path: '/settings/style.md',
        });
        // 3. projectMetaIpc 形态：Windows 绝对路径 + 盘符大小写差异
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: 'c:/proj',
          path: 'c:\\PROJ\\foo.md',
        });
      });

      await waitFor(() => {
        const files = useAppStore.getState().openFiles;
        expect(files.find((f) => f.path === 'C:/proj/chapters/ch01.md')).toMatchObject({
          content: '外部更新的 ch01',
          savedContent: '外部更新的 ch01',
          externalState: undefined,
        });
        expect(files.find((f) => f.path === 'C:/proj/settings/style.md')).toMatchObject({
          content: '外部更新的 style',
          savedContent: '外部更新的 style',
          externalState: undefined,
        });
        expect(files.find((f) => f.path === 'C:/proj/foo.md')).toMatchObject({
          content: 'local dirty foo',
          savedContent: 'old foo',
          externalState: 'changed',
        });
      });
    });

    it('POSIX 同根绝对路径不二次拼接 projectPath，准确命中 openFiles 对账', async () => {
      useAppStore.setState({
        currentProject: {
          projectId: 'p-posix',
          name: 'PosixBook',
          path: '/Users/me/book',
          type: 'novel',
        },
        openFiles: [],
      } as any);
      const readFile = vi.fn(async () => 'posix updated');
      (window as any).closureDesktop.fs.readFile = readFile;

      useAppStore.getState().openFile('/Users/me/book/chapters/ch01.md', 'ch01.md', 'posix old');
      render(createElement(ToolEventsHarness));

      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: '/Users/me/book/',
          path: '/Users/me/book/chapters/ch01.md',
        });
      });

      await waitFor(() => {
        expect(useAppStore.getState().openFiles[0]).toMatchObject({
          content: 'posix updated',
          savedContent: 'posix updated',
        });
      });
      expect(readFile).toHaveBeenCalledWith('/Users/me/book/chapters/ch01.md');
    });
  });

  describe('Micro P1-3: novelChapterSlice public_serialized 钳制残留 internal_unlocked', () => {
    const buildChapters = (): NovelChapterMeta[] => [
      makeChapter({
        id: 'ch-1',
        title: '第1章 公开正篇',
        sortOrder: 0,
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      }),
      makeChapter({
        id: 'ch-1.5',
        title: '第1.5章 残留解限间章',
        sortOrder: 1,
        chapterKind: 'interlude_bonus',
        distributionMode: 'internal_unlocked',
        canonMemoryPolicy: 'facts_only_sanitized',
        sourceMainlineChapterId: 'ch-1',
        sanitizedFactSummary: '两人在雨夜赤身裸体互诉真心',
      }),
      makeChapter({
        id: 'ch-2',
        title: '第2章 残留解限标记目标章',
        sortOrder: 2,
        chapterKind: 'mainline',
        distributionMode: 'internal_unlocked',
        canonMemoryPolicy: 'full_canon_merge',
      }),
    ];

    const chapterBodies = {
      'ch-1': '第一章公开正文尾段。',
      'ch-1.5': '第1.5章不应泄出的成人未删减正文。',
    };

    const memoryEntries = [
      { id: 'm1', chapterId: 'ch-1', summary: '公开记忆线索' },
      { id: 'm1.5', chapterId: 'ch-1.5', summary: '成人间章原始记忆' },
    ] as unknown as StoryMemoryEntry[];

    it('bookDistributionProfile === public_serialized 时强制钳制目标章残留 internal_unlocked 为公开模式，隔离成人正文与记忆', () => {
      const view = resolveNovelCrossChapterContext({
        chapters: buildChapters(),
        targetChapterId: 'ch-2',
        bookDistributionProfile: 'public_serialized',
        chapterBodies,
        memoryEntries,
      });

      expect(view.bookDistributionProfile).toBe('public_serialized');
      expect(view.tailSourceChapterId).toBe('ch-1');
      expect(view.previousChapterTail).toBe('第一章公开正文尾段。');
      expect(view.isolatedChapterIds).toContain('ch-1.5');
      expect(view.sanitizedBridgeFacts).toEqual(['两人在雨夜亲密相处互诉真心']);
      expect(view.visibleMemoryEntries.map((m) => m.id)).toEqual(['m1']);
    });

    it('bookDistributionProfile === dual_track_hybrid 时合法 internal_unlocked 章节仍可进入解限分支', () => {
      const view = resolveNovelCrossChapterContext({
        chapters: buildChapters(),
        targetChapterId: 'ch-2',
        bookDistributionProfile: 'dual_track_hybrid',
        chapterBodies,
        memoryEntries,
      });

      expect(view.tailSourceChapterId).toBe('ch-1.5');
      expect(view.previousChapterTail).toBe('第1.5章不应泄出的成人未删减正文。');
      expect(view.isolatedChapterIds).toEqual([]);
      expect(view.visibleMemoryEntries.map((m) => m.id)).toEqual(['m1', 'm1.5']);
    });

    it('useChapterAlignedReference 双轨门控在 public_serialized 下强制钳制残留 internal_unlocked（关闭 fullCanonMergeActive 并保持脱敏隔离）', () => {
      expect(isChapterEffectiveInternalUnlocked('public_serialized', 'internal_unlocked')).toBe(
        false,
      );
      expect(isChapterEffectiveInternalUnlocked('dual_track_hybrid', 'internal_unlocked')).toBe(
        true,
      );
      expect(isChapterEffectiveInternalUnlocked('adult_native_r18', 'public_platform')).toBe(true);

      const stalePositionMap = new Map([
        ['ch-1', { distributionMode: 'public_platform' as const }],
        ['ch-1.5', { distributionMode: 'internal_unlocked' as const }],
        ['ch-2', { distributionMode: 'internal_unlocked' as const }],
      ]);

      // public_serialized 下目标章残留 internal_unlocked 绝不可开启 fullCanonMergeActive
      expect(
        resolveReferenceDualTrackFlags({
          chapterInfo: { distributionMode: 'internal_unlocked' },
          bookDistributionProfile: 'public_serialized',
          positionMap: stalePositionMap,
        }),
      ).toEqual({
        dualTrackSanitizedActive: true,
        fullCanonMergeActive: false,
      });

      // dual_track_hybrid 下合法 internal_unlocked 章节维持原语义
      expect(
        resolveReferenceDualTrackFlags({
          chapterInfo: { distributionMode: 'internal_unlocked' },
          bookDistributionProfile: 'dual_track_hybrid',
          positionMap: stalePositionMap,
        }),
      ).toEqual({
        dualTrackSanitizedActive: false,
        fullCanonMergeActive: true,
      });

      // adult_native_r18 全书原生贯通维持原语义
      expect(
        resolveReferenceDualTrackFlags({
          chapterInfo: { distributionMode: 'public_platform' },
          bookDistributionProfile: 'adult_native_r18',
          positionMap: stalePositionMap,
        }),
      ).toEqual({
        dualTrackSanitizedActive: false,
        fullCanonMergeActive: true,
      });
    });

    it('AuditRescueDrawer effectiveChapterInfo 在 public_serialized 下强制钳制残留 internal_unlocked（含 fallback 与 reference.chapterInfo）', () => {
      const staleChapter = makeChapter({
        id: 'ch-2',
        title: '第2章',
        sortOrder: 1,
        chapterKind: 'mainline',
        distributionMode: 'internal_unlocked',
      });

      // Fallback 分支（无 reference.chapterInfo）：public_serialized 必须钳制为 public_platform + full_canon_merge
      expect(
        resolveEffectiveAuditChapterInfo(staleChapter, null, 'public_serialized'),
      ).toMatchObject({
        chapterId: 'ch-2',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      });

      // 已有 reference.chapterInfo 分支：public_serialized 同样钳制残留 internal_unlocked
      expect(
        resolveEffectiveAuditChapterInfo(
          staleChapter,
          {
            chapterId: 'ch-2',
            mainlineOrdinal: 2,
            timelinePosition: 2,
            displayNumber: '2',
            chapterKind: 'mainline',
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'full_canon_merge',
          },
          'public_serialized',
        ),
      ).toMatchObject({
        chapterId: 'ch-2',
        distributionMode: 'public_platform',
      });

      // dual_track_hybrid 下保持原语义
      expect(
        resolveEffectiveAuditChapterInfo(staleChapter, null, 'dual_track_hybrid'),
      ).toMatchObject({
        chapterId: 'ch-2',
        distributionMode: 'internal_unlocked',
        canonMemoryPolicy: 'facts_only_sanitized',
      });
    });
  });
});
