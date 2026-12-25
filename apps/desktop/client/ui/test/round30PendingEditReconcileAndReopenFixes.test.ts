// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrawVariantsModal } from '../src/features/cocreation/DrawVariantsModal';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { AppConfirmDialog } from '../src/shared/components/shells';
import { StudioDictionarySettingsPage } from '../src/shared/components/settings/StudioDictionarySettingsPage';
import { useToolEvents } from '../src/shared/hooks/useToolEvents';
import { useAppStore } from '../src/shared/store/appStore';
import { useMaterialsStore } from '../src/shared/store/materialsStore';
import { useCraftStore } from '../src/shared/store/craftStore';
import { useDeconStore } from '../src/shared/store/deconStore';
import { registerEditorContentFlush } from '../src/shared/store/editorContentFlush';
import {
  coordinatePendingEdit,
  flushAllPendingEdits,
  getPendingEditDiagnostics,
  hasPendingEdits,
  resetPendingEditCoordinatorForTests,
} from '../src/shared/store/pendingEditCoordinator';
import { registerProjectReset, runProjectResets } from '../src/shared/store/resetRegistry';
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

function ToolEventsHarness() {
  useToolEvents();
  return null;
}

const TEST_MODEL_CONFIG = {
  keys: [
    {
      id: 'k1',
      name: 'Primary',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      models: [{ id: 'writer-pro', alias: 'Writer Pro', capability: 'text', enabled: true }],
    },
  ],
};

describe('Round 30 (P1C26) UI 非视觉状态机与同步竞态修复', () => {
  const initialAppState = useAppStore.getState();

  beforeEach(() => {
    localStorage.clear();
    resetPendingEditCoordinatorForTests();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(initialAppState, true);
  });

  afterEach(() => {
    cleanup();
    resetPendingEditCoordinatorForTests();
    useAppStore.setState(initialAppState, true);
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    vi.restoreAllMocks();
  });

  describe('Micro P1-1: pendingEditCoordinator 接入 registerProjectReset 与 DrawVariantsModal 失败自动确认', () => {
    it('切项目/关项目触发 runProjectResets() 清空 unresolvedFailures，且旧项目迟到拒绝不重新污染新项目', async () => {
      const staleOp = deferred<void>();

      await expect(
        coordinatePendingEdit({
          key: 'draw-variant:chapters/ch01.md',
          persist: async () => {
            throw new Error('old project write failed');
          },
        }),
      ).rejects.toThrow('old project write failed');

      expect(hasPendingEdits()).toBe(true);
      expect(getPendingEditDiagnostics().failedKeys).toEqual(['draw-variant:chapters/ch01.md']);

      // 启动一个在途写操作（切项目后才拒绝）
      const inFlightFromOldProject = coordinatePendingEdit({
        key: 'draw-variant:chapters/ch02.md',
        persist: () => staleOp.promise,
      });

      // 模拟切项目/关项目触发全局重置
      runProjectResets();

      expect(getPendingEditDiagnostics().failedKeys).toEqual([]);
      expect(hasPendingEdits()).toBe(true); // 仍有旧 promise 未 settle

      // 旧项目在途写拒绝后，不得在新项目 epoch 中重新写入 unresolvedFailures
      staleOp.reject(new Error('late stale rejection'));
      await expect(inFlightFromOldProject).rejects.toThrow('late stale rejection');
      await Promise.resolve();

      expect(hasPendingEdits()).toBe(false);
      expect(getPendingEditDiagnostics().failedKeys).toEqual([]);
      await expect(flushAllPendingEdits()).resolves.toMatchObject({ failedKeys: [], errors: [] });
    });

    it('DrawVariantsModal selectDrawVariant 失败弹 toast 后调用 acknowledgePendingEditFailure，不锁死 Git 与关窗守卫', async () => {
      const selectDrawVariant = vi.fn(async () => {
        throw new Error('baseline hash mismatch');
      });
      const runDrawVariants = vi.fn(async () => ({
        drawSessionId: 'draw-r30-1',
        projectPath: '/book-r30',
        targetChapterId: 'ch-1',
        effectiveRatingTrack: 'all_ages',
        baselineHash: 'hash-1',
        createdAt: Date.now(),
        committed: false,
        variants: [
          {
            variantId: 'var-a',
            index: 0,
            label: '冷峻写实',
            stylePrompt: 'Tight pacing',
            status: 'ok',
            text: '变体正文 A',
            contentSha256: 'sha-a',
            latencyMs: 120,
            metrics: {
              charCount: 6,
              paragraphCount: 1,
              dialogueRatio: 0.1,
              avgSentenceLength: 6,
              sentenceLengthStdDev: 0,
              lexicalDiversity: 0.9,
            },
          },
        ],
      }));

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        agent: {
          runDrawVariants,
          selectDrawVariant,
        },
        fs: {
          readFile: vi.fn(async () => 'old text'),
          writeFile: vi.fn(async () => true),
        },
      };

      useAppStore.setState({
        currentProject: { projectId: 'p-r30', name: 'R30 Book', path: '/book-r30', type: 'novel' },
        resolvedLocale: 'en-US',
        modelConfig: TEST_MODEL_CONFIG,
        novelChapters: [
          {
            id: 'ch-1',
            title: 'Chapter 1',
            sortOrder: 0,
            status: 'draft',
            sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
          },
        ],
        openFiles: [],
      } as never);

      render(
        createElement(
          FluentProvider,
          { theme: webLightTheme },
          createElement(DrawVariantsModal, {
            open: true,
            onClose: vi.fn(),
            projectPath: '/book-r30',
            targetChapterId: 'ch-1',
          }),
          createElement(AppConfirmDialog),
        ),
      );

      fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
        target: { value: 'rainy rooftop' },
      });
      fireEvent.click(screen.getByTestId('draw-run-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('draw-variant-card-var-a')).toBeTruthy();
      });

      fireEvent.click(screen.getByTestId('draw-adopt-var-a'));
      const confirmDialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(confirmDialog).getByRole('button', { name: /adopt/i }));

      await waitFor(() => {
        expect(selectDrawVariant).toHaveBeenCalledTimes(1);
        expect(useToastStore.getState().toasts.some((item) => item.level === 'error')).toBe(true);
      });

      // 关键断言：向用户呈示失败后已确认该 pendingEdit 失败，不再残留锁死 hasPendingEdits / flushAllPendingEdits
      expect(hasPendingEdits()).toBe(false);
      expect(getPendingEditDiagnostics().failedKeys).toEqual([]);
      await expect(flushAllPendingEdits()).resolves.toMatchObject({ failedKeys: [], errors: [] });
    });

    it('DrawVariantsModal 提交在途切章/关窗后若 selectDrawVariant 拒绝，也会清理废弃失败不锁死协调器', async () => {
      const pendingSelect = deferred<never>();
      const selectDrawVariant = vi.fn(() => pendingSelect.promise);
      const runDrawVariants = vi.fn(async () => ({
        drawSessionId: 'draw-r30-2',
        projectPath: '/book-r30',
        targetChapterId: 'ch-1',
        effectiveRatingTrack: 'all_ages',
        baselineHash: 'hash-2',
        createdAt: Date.now(),
        committed: false,
        variants: [
          {
            variantId: 'var-a',
            index: 0,
            label: '风格 A',
            stylePrompt: 'Tense',
            status: 'ok',
            text: '正文 A',
            contentSha256: 'sha-b',
            latencyMs: 100,
            metrics: {
              charCount: 4,
              paragraphCount: 1,
              dialogueRatio: 0,
              avgSentenceLength: 4,
              sentenceLengthStdDev: 0,
              lexicalDiversity: 1,
            },
          },
        ],
      }));

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        agent: { runDrawVariants, selectDrawVariant },
        fs: { readFile: vi.fn(async () => 'old text'), writeFile: vi.fn(async () => true) },
      };

      useAppStore.setState({
        currentProject: { projectId: 'p-r30', name: 'R30 Book', path: '/book-r30', type: 'novel' },
        resolvedLocale: 'en-US',
        modelConfig: TEST_MODEL_CONFIG,
        novelChapters: [
          {
            id: 'ch-1',
            title: 'Chapter 1',
            sortOrder: 0,
            status: 'draft',
            sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
          },
        ],
        openFiles: [],
      } as never);

      const { rerender } = render(
        createElement(
          FluentProvider,
          { theme: webLightTheme },
          createElement(DrawVariantsModal, {
            open: true,
            onClose: vi.fn(),
            projectPath: '/book-r30',
            targetChapterId: 'ch-1',
          }),
          createElement(AppConfirmDialog),
        ),
      );

      fireEvent.change(screen.getByTestId('draw-base-prompt-input'), {
        target: { value: 'storm' },
      });
      fireEvent.click(screen.getByTestId('draw-run-btn'));
      await waitFor(() => expect(screen.getByTestId('draw-adopt-var-a')).toBeTruthy());

      fireEvent.click(screen.getByTestId('draw-adopt-var-a'));
      const confirmDialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(confirmDialog).getByRole('button', { name: /adopt/i }));
      await waitFor(() => expect(selectDrawVariant).toHaveBeenCalledTimes(1));

      // 提交在途时关闭弹窗使 contextEpochRef 递增
      rerender(
        createElement(
          FluentProvider,
          { theme: webLightTheme },
          createElement(DrawVariantsModal, {
            open: false,
            onClose: vi.fn(),
            projectPath: '/book-r30',
            targetChapterId: 'ch-1',
          }),
          createElement(AppConfirmDialog),
        ),
      );

      await act(async () => {
        pendingSelect.reject(new Error('network error after close'));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(hasPendingEdits()).toBe(false);
      expect(getPendingEditDiagnostics().failedKeys).toEqual([]);
    });
  });

  describe('Micro P1-2: fileTabsSlice.reconcileExternalFile 与 useToolEvents.reconcileTab 防抖丢字、乱序假冲突与外删幽灵', () => {
    let emitToolEvent: ((event: { type: string; [key: string]: unknown }) => void) | null = null;

    beforeEach(() => {
      emitToolEvent = null;
      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'Book', path: 'C:/proj', type: 'novel' },
        projectOpenEpoch: 1,
        openFiles: [],
        activeFilePath: null,
        recentlyClosed: [],
        pinnedPaths: new Set(),
      } as never);
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        agent: {
          onToolEvent: vi.fn((cb: (event: { type: string; [key: string]: unknown }) => void) => {
            emitToolEvent = cb;
            return vi.fn();
          }),
        },
        fs: {
          readFile: vi.fn(async () => 'disk'),
          writeFile: vi.fn(async () => true),
          wordCount: vi.fn(async () => 0),
          readDirectory: vi.fn(async () => []),
        },
      };
    });

    it('编辑器 200ms 防抖缓冲未刷盘时收到外部 file:changed，先 flushPendingEditorContent 保护用户输入并标 changed 冲突', async () => {
      const filePath = 'C:/proj/chapters/ch01.md';
      useAppStore.getState().openFile(filePath, 'ch01.md', 'v0');

      let bufferedEditorDraft = 'v0 + 刚敲的未防抖输入';
      const unregisterFlush = registerEditorContentFlush(() => {
        if (bufferedEditorDraft !== null) {
          useAppStore.getState().updateFileContent(filePath, bufferedEditorDraft);
        }
      });

      try {
        // 1. 直接调 reconcileExternalFile 也必须先刷出编辑器防抖缓冲，绝不静默覆盖
        useAppStore.getState().reconcileExternalFile(filePath, 'external-v1', 'v0');
        expect(useAppStore.getState().openFiles[0]).toMatchObject({
          content: 'v0 + 刚敲的未防抖输入',
          savedContent: 'v0',
          externalState: 'changed',
        });

        // 2. 通过 useToolEvents file:changed（并在 readFile 期间继续在防抖缓冲输入）
        useAppStore.setState({ openFiles: [] } as never);
        useAppStore.getState().openFile(filePath, 'ch01.md', 'base');
        bufferedEditorDraft = 'base';
        const readGate = deferred<string>();
        (
          window as unknown as { closureDesktop: { fs: { readFile: ReturnType<typeof vi.fn> } } }
        ).closureDesktop.fs.readFile = vi.fn(() => readGate.promise);

        render(createElement(ToolEventsHarness));

        act(() => {
          emitToolEvent?.({
            type: 'file:changed',
            projectPath: 'C:/proj',
            path: 'chapters/ch01.md',
          });
        });
        // readFile 在途时用户在编辑器防抖缓冲中输入（尚未同步进 Zustand）
        bufferedEditorDraft = 'base + readFile在途防抖输入';

        await act(async () => {
          readGate.resolve('external-disk-v2');
          await Promise.resolve();
          await Promise.resolve();
        });

        await waitFor(() => {
          expect(useAppStore.getState().openFiles[0]).toMatchObject({
            content: 'base + readFile在途防抖输入',
            savedContent: 'base',
            externalState: 'changed',
          });
        });
      } finally {
        unregisterFlush();
      }
    });

    it('连续两次 file:changed 乱序返回（V2 先于 V1）时按规范路径 reqSeq 丢弃迟到 V1，不误报 changedSinceRead 冲突横幅', async () => {
      const filePath = 'C:/proj/chapters/ch01.md';
      useAppStore.getState().openFile(filePath, 'ch01.md', 'v0');

      const readV1 = deferred<string>();
      const readV2 = deferred<string>();
      (
        window as unknown as { closureDesktop: { fs: { readFile: ReturnType<typeof vi.fn> } } }
      ).closureDesktop.fs.readFile = vi
        .fn()
        .mockImplementationOnce(() => readV1.promise)
        .mockImplementationOnce(() => readV2.promise);

      render(createElement(ToolEventsHarness));

      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: 'C:/proj',
          path: '/chapters/ch01.md',
        });
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: 'c:\\PROJ\\',
          path: 'c:\\PROJ\\chapters\\ch01.md',
        });
      });

      // V2 先返回
      await act(async () => {
        readV2.resolve('v2-latest');
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(useAppStore.getState().openFiles[0]).toMatchObject({
        content: 'v2-latest',
        savedContent: 'v2-latest',
        externalState: undefined,
      });

      // V1 迟到返回 -> 必须被 reqSeq 丢弃，不能触发 changedSinceRead 假冲突
      await act(async () => {
        readV1.resolve('v1-stale');
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(useAppStore.getState().openFiles[0]).toMatchObject({
        content: 'v2-latest',
        savedContent: 'v2-latest',
        externalState: undefined,
      });
    });

    it('reconcileTab 在 readFile 在途期间切项目或递增 projectOpenEpoch 时丢弃旧回包，绝不串写', async () => {
      const filePath = 'C:/proj/chapters/ch01.md';
      useAppStore.getState().openFile(filePath, 'ch01.md', 'old-branch-v0');

      const readOldEpoch = deferred<string>();
      (
        window as unknown as { closureDesktop: { fs: { readFile: ReturnType<typeof vi.fn> } } }
      ).closureDesktop.fs.readFile = vi.fn(() => readOldEpoch.promise);

      render(createElement(ToolEventsHarness));

      act(() => {
        emitToolEvent?.({ type: 'file:changed', projectPath: 'C:/proj', path: 'chapters/ch01.md' });
      });

      // 模拟同路径重开 / Git 切分支导致 projectOpenEpoch 变化，并在新 epoch 中打开同路径标签
      useAppStore.setState({ projectOpenEpoch: 2 } as never);
      useAppStore.getState().openFile(filePath, 'ch01.md', 'new-epoch-v1');

      await act(async () => {
        readOldEpoch.resolve('stale-old-epoch-content');
        await Promise.resolve();
        await Promise.resolve();
      });

      const tabAfter = useAppStore.getState().openFiles[0];
      expect(tabAfter).toMatchObject({
        content: 'new-epoch-v1',
        savedContent: 'new-epoch-v1',
      });
      expect(tabAfter?.externalState).toBeUndefined();
    });

    it('干净标签外部删除时标 diskAbsent=true（后续编辑保存走 CAS expected=null），若读盘前后刚打字变脏则维持 externalState=deleted', async () => {
      const cleanPath = 'C:/proj/chapters/clean-del.md';
      const dirtyPath = 'C:/proj/chapters/dirty-del.md';
      const writeFile = vi.fn(async () => true);
      const readClean = deferred<string | null>();
      const readDirty = deferred<string | null>();
      (
        window as unknown as {
          closureDesktop: {
            fs: { readFile: ReturnType<typeof vi.fn>; writeFile: ReturnType<typeof vi.fn> };
          };
        }
      ).closureDesktop.fs.readFile = vi.fn((p: string) =>
        p === cleanPath ? readClean.promise : readDirty.promise,
      );
      (
        window as unknown as { closureDesktop: { fs: { writeFile: ReturnType<typeof vi.fn> } } }
      ).closureDesktop.fs.writeFile = writeFile;

      useAppStore.getState().openFile(cleanPath, 'clean-del.md', 'saved-clean');
      useAppStore.getState().openFile(dirtyPath, 'dirty-del.md', 'saved-dirty');

      let bufferedDirtyText = 'saved-dirty';
      const unregisterFlush = registerEditorContentFlush(() => {
        if (bufferedDirtyText !== 'saved-dirty') {
          useAppStore.getState().updateFileContent(dirtyPath, bufferedDirtyText);
        }
      });

      try {
        render(createElement(ToolEventsHarness));

        act(() => {
          emitToolEvent?.({
            type: 'file:changed',
            projectPath: 'C:/proj',
            paths: ['chapters/clean-del.md', 'chapters/dirty-del.md'],
          });
        });

        // dirty-del 在 readFile 期间用户刚在防抖缓冲中敲入新字
        bufferedDirtyText = 'user-typed-before-delete-resolved';

        await act(async () => {
          readClean.resolve(null);
          readDirty.resolve(null);
          await Promise.resolve();
          await Promise.resolve();
        });

        // 1. 干净标签外删 -> 标 diskAbsent: true（非幽灵标签），后续编辑保存走 expected=null 建盘成功
        const cleanTab = useAppStore.getState().openFiles.find((f) => f.path === cleanPath);
        expect(cleanTab).toMatchObject({
          content: 'saved-clean',
          savedContent: 'saved-clean',
          diskAbsent: true,
        });
        expect(cleanTab?.externalState).toBeUndefined();

        useAppStore.getState().updateFileContent(cleanPath, 'recreated-after-delete');
        const savedOk = await useAppStore.getState().saveFile(cleanPath);
        expect(savedOk).toBe(true);
        expect(writeFile).toHaveBeenCalledWith(cleanPath, 'recreated-after-delete', null);
        expect(useAppStore.getState().openFiles.find((f) => f.path === cleanPath)?.diskAbsent).toBe(
          false,
        );

        // 2. 脏标签外删 -> 维持 externalState: 'deleted' 与用户输入保护
        const dirtyTab = useAppStore.getState().openFiles.find((f) => f.path === dirtyPath);
        expect(dirtyTab).toMatchObject({
          content: 'user-typed-before-delete-resolved',
          savedContent: 'saved-dirty',
          externalState: 'deleted',
        });
      } finally {
        unregisterFlush();
      }
    });
  });

  describe('Micro P2-7: isSamePathReopen 与 reloadProjectAfterGitCheckout 触发 runProjectResets() 并递增 projectOpenEpoch', () => {
    it('同路径重开（isSamePathReopen）先执行 runProjectResets() 清理业务缓存与 pendingEdit 失败，再重水合文档', async () => {
      const projectPath = 'C:/proj/reopen-r30';
      let version = 1;
      const loadProjectDocument = vi.fn(async () => ({
        meta: { project_id: '00930', name: `Reopen v${version}`, type: 'novel', version: 1 },
        outline_v2: { title: `Outline v${version}` },
        novel: { chapters: [] },
      }));
      const wordCount = vi.fn(async () => (version === 1 ? 1000 : 2000));

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        project: { loadProjectDocument },
        fs: { readDirectory: vi.fn(async () => []), wordCount, readFile: vi.fn(async () => null) },
        assets: { listTasks: vi.fn(async () => []) },
      };

      const resetSpy = vi.fn();
      let armed = true;
      registerProjectReset(() => {
        if (armed) resetSpy();
      });

      try {
        await useAppStore.getState().openProject({
          projectId: '00930',
          name: 'Reopen v1',
          path: projectPath,
          type: 'novel',
        });
        await waitFor(() => {
          expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
          expect(useAppStore.getState().projectWordCount).toBe(1000);
        });

        // 注入残留业务缓存与未解 pendingEdit 失败
        useMaterialsStore.setState({ materialsList: [{ materialId: 'mat-stale' }] as never });
        useCraftStore.setState({ craftCards: [{ cardId: 'craft-stale' }] as never });
        useDeconStore.setState({ deconJobs: [{ jobId: 'decon-stale' }] as never });
        await expect(
          coordinatePendingEdit({
            key: 'draw-variant:chapters/stale.md',
            persist: async () => {
              throw new Error('stale failure before reopen');
            },
          }),
        ).rejects.toThrow('stale failure before reopen');
        expect(hasPendingEdits()).toBe(true);

        resetSpy.mockClear();
        const epochBefore = useAppStore.getState().projectOpenEpoch;
        version = 2;

        // 同路径重开
        const res = await useAppStore.getState().openProject({
          projectId: '00930',
          name: 'Reopen v2',
          path: projectPath,
          type: 'novel',
        });
        expect(res.opened).toBe(true);

        await waitFor(() => {
          expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
          expect(useAppStore.getState().projectWordCount).toBe(2000);
        });

        expect(resetSpy).toHaveBeenCalledTimes(1);
        expect(useAppStore.getState().projectOpenEpoch).toBeGreaterThan(epochBefore);
        expect(useMaterialsStore.getState().materialsList).toEqual([]);
        expect(useCraftStore.getState().craftCards).toEqual([]);
        expect(useDeconStore.getState().deconJobs).toEqual([]);
        expect(hasPendingEdits()).toBe(false);
        expect(useAppStore.getState().creativeFields.outline).toEqual({ title: 'Outline v2' });
      } finally {
        armed = false;
      }
    });

    it('reloadProjectAfterGitCheckout 清空业务缓存 Slice、保留并重载 openFiles、递增 projectOpenEpoch 且不重复触发 isSamePathReopen', async () => {
      const projectPath = 'C:/proj/git-branch-r30';
      const keepPath = `${projectPath}/chapters/ch1.md`;
      const gonePath = `${projectPath}/chapters/only-old-branch.md`;
      const loadProjectDocument = vi.fn(async () => ({
        meta: { project_id: '00931', name: 'Git Branch Book', type: 'novel', version: 1 },
        outline_v2: { title: 'New Branch Outline' },
        novel: { chapters: [] },
      }));
      const readFile = vi.fn(async (p: string) =>
        p === keepPath ? 'new-branch-ch1-content' : null,
      );
      const wordCount = vi.fn(async () => 3456);

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        project: { loadProjectDocument },
        fs: { readDirectory: vi.fn(async () => []), readFile, wordCount },
        assets: { listTasks: vi.fn(async () => []) },
        git: { gitIsRepo: vi.fn(async () => true), gitStatusCount: vi.fn(async () => 0) },
      };

      const resetSpy = vi.fn();
      let armed = true;
      registerProjectReset(() => {
        if (armed) resetSpy();
      });

      try {
        await useAppStore.getState().openProject({
          projectId: '00931',
          name: 'Git Branch Book',
          path: projectPath,
          type: 'novel',
        });
        await waitFor(() => expect(useAppStore.getState().projectDocumentHydrated).toBe(true));

        // 准备旧分支的已开标签、页面导航态、业务缓存 Slice 与 pendingEdit 失败
        useAppStore.getState().openFile(keepPath, 'ch1.md', 'old-branch-ch1');
        useAppStore.getState().openFile(gonePath, 'only-old-branch.md', 'old-branch-only');
        useAppStore.getState().togglePinTab(keepPath);
        useAppStore.setState({
          activePage: 'materials',
          mainView: 'files',
          activeSidebarPanel: 'timeline',
        } as never);
        useMaterialsStore.setState({ materialsList: [{ materialId: 'old-branch-mat' }] as never });
        useCraftStore.setState({ craftCards: [{ cardId: 'old-branch-craft' }] as never });
        useDeconStore.setState({ deconJobs: [{ jobId: 'old-branch-decon' }] as never });
        await expect(
          coordinatePendingEdit({
            key: 'draw-variant:chapters/ch1.md',
            persist: async () => {
              throw new Error('old branch failure');
            },
          }),
        ).rejects.toThrow('old branch failure');

        loadProjectDocument.mockClear();
        resetSpy.mockClear();
        const epochBefore = useAppStore.getState().projectOpenEpoch;
        const worktreeRevBefore = useAppStore.getState().projectWorktreeRevision;

        await useAppStore.getState().reloadProjectAfterGitCheckout(projectPath);

        // 1. 触发一次 runProjectResets() 清空旧分支业务缓存与 pendingEdit 失败
        expect(resetSpy).toHaveBeenCalledTimes(1);
        expect(useMaterialsStore.getState().materialsList).toEqual([]);
        expect(useCraftStore.getState().craftCards).toEqual([]);
        expect(useDeconStore.getState().deconJobs).toEqual([]);
        expect(hasPendingEdits()).toBe(false);

        // 2. 递增 projectOpenEpoch（驱动 App.tsx 可见页边沿重载）与 projectWorktreeRevision
        expect(useAppStore.getState().projectOpenEpoch).toBe(epochBefore + 1);
        expect(useAppStore.getState().projectWorktreeRevision).toBe(worktreeRevBefore + 1);

        // 3. 保留并按新分支磁盘内容重载 openFiles（不存在于新分支的标签自动关闭），保持视图/侧边栏导航态
        expect(useAppStore.getState().openFiles.map((f) => f.path)).toEqual([keepPath]);
        expect(useAppStore.getState().openFiles[0]).toMatchObject({
          content: 'new-branch-ch1-content',
          savedContent: 'new-branch-ch1-content',
        });
        expect(useAppStore.getState().pinnedPaths.has(keepPath)).toBe(true);
        expect(useAppStore.getState().activePage).toBe('materials');
        expect(useAppStore.getState().mainView).toBe('files');
        expect(useAppStore.getState().activeSidebarPanel).toBe('timeline');

        // 4. 仅由 worktreeReloadHandler 刷新一次文档，不因 projectOpenEpoch 递增误触发二次 isSamePathReopen
        expect(loadProjectDocument).toHaveBeenCalledTimes(1);
        expect(useAppStore.getState().creativeFields.outline).toEqual({
          title: 'New Branch Outline',
        });
        expect(useAppStore.getState().projectWordCount).toBe(3456);
      } finally {
        armed = false;
      }
    });

    it('P2-3: projectOpenEpoch 经 closeProject + reloadProjectAfterGitCheckout + openProjectShell 回写严格单调递增不回退', async () => {
      const projectPath = 'C:/proj/monotonic-epoch-r30';
      let shellEpoch = 1;
      const openProjectShell = vi.fn(async () => ({
        projectId: '00932',
        openEpoch: shellEpoch,
        meta: { project_id: '00932', name: 'Monotonic Book', type: 'novel', version: 1 },
        creativeFields: { outline: { title: `Shell v${shellEpoch}` } },
        storedChapters: [],
        initialWordCount: 100 * shellEpoch,
      }));
      const reconcileChaptersMeta = vi.fn(async (_p: string, epoch?: number) => ({
        openEpoch: epoch ?? 0,
        changed: false,
        totalWordCount: 100 * (epoch ?? 1),
        chapters: [],
      }));

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        project: {
          openProjectShell,
          reconcileChaptersMeta,
          unwatchProject: vi.fn(async () => undefined),
        },
        fs: {
          readDirectory: vi.fn(async () => []),
          readFile: vi.fn(async () => null),
          wordCount: vi.fn(async () => 200),
        },
        assets: { listTasks: vi.fn(async () => []) },
        git: { gitIsRepo: vi.fn(async () => true), gitStatusCount: vi.fn(async () => 0) },
      };

      const observedEpochs: number[] = [];
      const unsub = useAppStore.subscribe((state, prev) => {
        if (state.projectOpenEpoch !== prev.projectOpenEpoch) {
          observedEpochs.push(state.projectOpenEpoch);
        }
      });

      try {
        // 1. 打开并关闭项目若干次，使前端 projectOpenEpoch 高于主进程 shell.openEpoch
        await useAppStore.getState().openProject({
          projectId: '00932',
          name: 'Monotonic Book',
          path: projectPath,
          type: 'novel',
        });
        await waitFor(() => expect(useAppStore.getState().projectDocumentHydrated).toBe(true));
        await useAppStore.getState().closeProject();
        await useAppStore.getState().closeProject();

        shellEpoch = 2;
        await useAppStore.getState().openProject({
          projectId: '00932',
          name: 'Monotonic Book',
          path: projectPath,
          type: 'novel',
        });
        await waitFor(() => expect(useAppStore.getState().projectDocumentHydrated).toBe(true));
        const epochAfterReopen = useAppStore.getState().projectOpenEpoch;
        expect(epochAfterReopen).toBeGreaterThan(shellEpoch);

        // 2. reloadProjectAfterGitCheckout 本地 +1，再经 openProjectShell 返回较小的 shell.openEpoch=3，绝不能倒退或二次跳变
        observedEpochs.length = 0;
        shellEpoch = 3;
        await useAppStore.getState().reloadProjectAfterGitCheckout(projectPath);

        expect(useAppStore.getState().projectOpenEpoch).toBe(epochAfterReopen + 1);
        expect(observedEpochs).toEqual([epochAfterReopen + 1]);

        // 3. 直接调用 setProjectOpenEpoch 传更小值也不得倒退
        useAppStore.getState().setProjectOpenEpoch(1);
        expect(useAppStore.getState().projectOpenEpoch).toBe(epochAfterReopen + 1);

        // 4. Stage 2A 对账仍使用有效 storeOpenEpoch / shellOpenEpoch 正常执行
        await waitFor(() => expect(reconcileChaptersMeta).toHaveBeenCalledWith(projectPath, 3));
      } finally {
        unsub();
      }
    });

    it('W6 回归: openProject(A) -> closeProject() -> openProject(B) 解耦主进程 activeHydrationEpoch 与渲染端 projectOpenEpoch，正常推进至 ready 清除且 reloadProjectAfterGitCheckout 清空滞留 hydrationProgress', async () => {
      const pathA = 'C:/proj/hydration-a';
      const pathB = 'C:/proj/hydration-b';
      let mainEpoch = 0;
      let emitHydration:
        | ((evt: {
            projectPath: string;
            epoch: number;
            phase: 'shell' | 'chapters' | 'sources' | 'indexing' | 'ready';
            current?: number;
            total?: number;
          }) => void)
        | null = null;

      const onProjectHydrationProgress = vi.fn(
        (
          cb: (evt: {
            projectPath: string;
            epoch: number;
            phase: 'shell' | 'chapters' | 'sources' | 'indexing' | 'ready';
            current?: number;
            total?: number;
          }) => void,
        ) => {
          emitHydration = cb;
          return () => {
            if (emitHydration === cb) emitHydration = null;
          };
        },
      );
      const openProjectShell = vi.fn(async (p: string) => {
        const epoch = ++mainEpoch;
        emitHydration?.({ projectPath: p, epoch, phase: 'shell' });
        return {
          projectId: p === pathA ? '00941' : '00942',
          openEpoch: epoch,
          meta: { project_id: p === pathA ? '00941' : '00942', name: p, type: 'novel', version: 1 },
          creativeFields: {},
          storedChapters: [],
          initialWordCount: 50,
        };
      });

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        project: {
          openProjectShell,
          reconcileChaptersMeta: vi.fn(async (_p: string, epoch?: number) => ({
            openEpoch: epoch ?? 0,
            changed: false,
            totalWordCount: 50,
            chapters: [],
          })),
          onProjectHydrationProgress,
          unwatchProject: vi.fn(async () => undefined),
        },
        fs: {
          readDirectory: vi.fn(async () => []),
          readFile: vi.fn(async () => null),
          wordCount: vi.fn(async () => 50),
        },
        assets: { listTasks: vi.fn(async () => []) },
        git: { gitIsRepo: vi.fn(async () => false), gitStatusCount: vi.fn(async () => 0) },
      };

      render(createElement(FluentProvider, { theme: webLightTheme }, createElement(StatusBar)));

      // 1. Open A (store=1, main=1) -> ready
      await act(async () => {
        await useAppStore.getState().openProject({
          projectId: '00941',
          name: 'Book A',
          path: pathA,
          type: 'novel',
        });
      });
      await waitFor(() => {
        expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
        expect(useAppStore.getState().activeHydrationEpoch).toBe(1);
      });
      act(() => {
        emitHydration?.({ projectPath: pathA, epoch: 1, phase: 'ready' });
      });
      expect(useAppStore.getState().hydrationProgress).toBeNull();
      expect(screen.queryByTestId('status-bar-hydration-pill')).toBeNull();

      // 2. Close A (store=2, main stays 1) -> Open B (store=3, main=2)
      await act(async () => {
        await useAppStore.getState().closeProject();
      });
      expect(useAppStore.getState().activeHydrationEpoch).toBeNull();
      expect(useAppStore.getState().hydrationProgress).toBeNull();

      await act(async () => {
        await useAppStore.getState().openProject({
          projectId: '00942',
          name: 'Book B',
          path: pathB,
          type: 'novel',
        });
      });
      await waitFor(() => {
        expect(useAppStore.getState().projectDocumentHydrated).toBe(true);
        expect(useAppStore.getState().activeHydrationEpoch).toBe(2);
      });
      expect(useAppStore.getState().projectOpenEpoch).toBeGreaterThan(2);

      // StatusBar shows frameless StatusIndicator (never Badge) for 'shell'
      const pill = await screen.findByTestId('status-bar-hydration-pill');
      expect(pill.classList.contains('closure-status-indicator')).toBe(true);
      expect(pill.classList.contains('fui-Badge')).toBe(false);

      // Stale epoch=1 event is ignored; matching epoch=2 advances sources -> ready and disappears
      act(() => {
        emitHydration?.({ projectPath: pathB, epoch: 1, phase: 'indexing' });
      });
      expect(useAppStore.getState().hydrationProgress?.phase).toBe('shell');

      act(() => {
        emitHydration?.({ projectPath: pathB, epoch: 2, phase: 'sources' });
      });
      expect(useAppStore.getState().hydrationProgress?.phase).toBe('sources');

      act(() => {
        emitHydration?.({ projectPath: pathB, epoch: 2, phase: 'ready' });
      });
      expect(useAppStore.getState().hydrationProgress).toBeNull();
      expect(screen.queryByTestId('status-bar-hydration-pill')).toBeNull();

      // 3. reloadProjectAfterGitCheckout clears lingering hydrationProgress & resets activeHydrationEpoch
      act(() => {
        emitHydration?.({ projectPath: pathB, epoch: 2, phase: 'indexing' });
      });
      expect(useAppStore.getState().hydrationProgress?.phase).toBe('indexing');

      // Remove openProjectShell for the checkout reload to prove checkout itself clears stale progress
      (
        window as unknown as {
          closureDesktop: { project: Record<string, unknown> };
        }
      ).closureDesktop.project = {
        loadProjectDocument: vi.fn(async () => ({
          meta: { project_id: '00942', name: 'Book B', type: 'novel', version: 1 },
          novel: { chapters: [] },
        })),
        onProjectHydrationProgress,
      };
      await act(async () => {
        await useAppStore.getState().reloadProjectAfterGitCheckout(pathB);
      });
      expect(useAppStore.getState().hydrationProgress).toBeNull();
      expect(useAppStore.getState().activeHydrationEpoch).toBeNull();
      expect(screen.queryByTestId('status-bar-hydration-pill')).toBeNull();
    });
  });

  describe('Round 30 审查修复: P1-2 目录选择 grant 接线与 P2-2 个人词典源空回执报错守卫', () => {
    it('StudioDictionarySettingsPage 选择文件夹走 codexPickLocalFiles({ mode: directory })，且 toggle=null / remove={removed:false} 不弹假成功', async () => {
      const pickProjectDirectory = vi.fn(async () => 'D:/LegacyWrongPicker');
      const codexPickLocalFiles = vi.fn(async () => [
        { grantId: 'grant-dir-1', filePath: 'D:/GrantedCodexDir', name: 'GrantedCodexDir' },
      ]);
      const codexToggleSource = vi.fn(async () => null);
      const codexRemoveSource = vi.fn(async () => ({ removed: false, removedEntries: 0 }));

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        project: { pickProjectDirectory },
        visualStudio: {
          dictionaryStats: vi.fn(async () => ({
            generalTags: 10,
            adultTags: 0,
            totalTags: 10,
            generalRecipes: 1,
            adultRecipes: 0,
            totalRecipes: 1,
            generalGuides: 0,
            adultGuides: 0,
            totalGuides: 0,
            codexEntries: 2,
            communityPackEntries: 0,
            communityPackCount: 0,
            adultLeakCount: 0,
          })),
          getScopePrefs: vi.fn(async () => ({
            includeLocalAdultRail: false,
            linkSafeVisualBlurShield: false,
            enabledCommunityPackIds: [],
            enabledCodexSourceIds: ['src-1'],
          })),
          codexListSources: vi.fn(async () => [
            {
              sourceId: 'src-1',
              label: '混合词典源',
              mode: 'directory',
              rootPaths: ['D:/GrantedCodexDir'],
              enabled: true,
              generalEntryCount: 5,
              adultOnlyEntryCount: 0,
              importedAt: '2026-11-27T00:00:00.000Z',
            },
          ]),
          codexPickLocalFiles,
          codexToggleSource,
          codexRemoveSource,
          listCommunityPacks: vi.fn(async () => []),
          publishToolsStatus: vi.fn(async () => ({
            tools: [],
            autoMosaicsHook: {
              enabled: false,
              executablePath: '',
              argsTemplate: '',
              timeoutMs: 30000,
            },
          })),
          creditsList: vi.fn(async () => []),
        },
      };

      const t = (key: string, vars?: Record<string, string | number>) =>
        vars ? `${key}:${JSON.stringify(vars)}` : key;

      render(
        createElement(
          FluentProvider,
          { theme: webLightTheme },
          createElement(StudioDictionarySettingsPage, { t }),
        ),
      );

      fireEvent.click(screen.getByTestId('visual-settings-tab-codex-importer'));
      fireEvent.click(await screen.findByTestId('codex-pick-dir-btn'));

      await waitFor(() => {
        expect(codexPickLocalFiles).toHaveBeenCalledWith({ mode: 'directory' });
        expect(screen.getByTestId('codex-paths-textarea')).toHaveValue('D:/GrantedCodexDir');
      });
      expect(pickProjectDirectory).not.toHaveBeenCalled();

      // toggle 返回 null -> 不翻本地开关、不弹成功提示、展示错误提示
      const toggle = await screen.findByTestId('codex-source-toggle-src-1');
      fireEvent.click(toggle);
      await waitFor(() => {
        expect(codexToggleSource).toHaveBeenCalledWith({ sourceId: 'src-1', enabled: false });
        expect(screen.getByText(/visualSettings\.codexImportFailed/)).toBeTruthy();
      });
      expect(screen.queryByText(/visualSettings\.codexSourceToggledNotice/)).toBeNull();
      expect(screen.getByTestId('codex-source-toggle-src-1')).toBeChecked();
      // remove 返回 { removed: false, removedEntries: 0 } -> 不移除列表项、不弹成功提示、展示错误提示
      fireEvent.click(screen.getByTestId('codex-source-remove-src-1'));
      await waitFor(() => {
        expect(codexRemoveSource).toHaveBeenCalledWith({ sourceId: 'src-1' });
        expect(screen.getByText(/source-not-removed/)).toBeTruthy();
      });
      expect(screen.queryByText(/visualSettings\.codexSourceRemovedNotice/)).toBeNull();
      expect(screen.getByTestId('codex-source-remove-src-1')).toBeTruthy();
    });
  });
});
