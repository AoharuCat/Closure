// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  createDefaultWritingRulesConfig,
  manuscriptExportSnapshotSchema,
  type ManuscriptExportSnapshot,
  type VisualAssetRecord,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { TopBar } from '../src/features/top-bar/TopBar';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { ExportDialog } from '../src/shared/components/ExportDialog';
import { PublishBundleWorkspace } from '../src/features/editor/visualAssets/studio/PublishBundleWorkspace';
import { CraftPage } from '../src/features/craft/CraftPage';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { visualStudioApi } from '../src/shared/api/visualStudioApi';
import { translate } from '../src/shared/i18n/useI18n';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';

const PROJ_A: ProjectMeta = {
  projectId: '00051',
  name: '霜雪纪',
  path: 'C:/Synthetic-P1C1/BookA',
  type: 'novel',
};

const PROJ_B: ProjectMeta = {
  projectId: '00052',
  name: '星渊录',
  path: 'C:/Synthetic-P1C1/BookB',
  type: 'novel',
};

function makeSnapshot(
  project: ProjectMeta,
  body = '---\norder: 0\n---\n# 第一章 雪夜\n\n测试正文内容。',
): ManuscriptExportSnapshot {
  const work = {
    namespace: 'project' as const,
    registryId: project.projectId!,
    workId: `work-${project.projectId}`,
  };
  const byteLength = new TextEncoder().encode(body).length;
  const fileHash = 'a'.repeat(64);
  const docHash = 'b'.repeat(64);
  const absPath = `${project.path}/chapters/ch-1.md`;
  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000051',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath: project.path,
    realProjectPath: project.path,
    work,
    project: { name: project.name, type: 'novel', version: 1 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${project.path}/project.yaml`,
      realPath: `${project.path}/project.yaml`,
      byteLength: 100,
      sha256: docHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '1',
        contentHash: docHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters: [
      {
        id: 'ch-1',
        title: '第一章 雪夜',
        sortOrder: 0,
        body,
        sections: [
          {
            id: 'ch-1-main',
            sortOrder: 0,
            contentFile: 'chapters/ch-1.md',
            content: body,
            proof: {
              relativePath: 'chapters/ch-1.md',
              absolutePath: absPath,
              realPath: absPath,
              byteLength,
              sha256: fileHash,
              sourceRef: {
                work,
                domain: 'chapter-file',
                sourceId: 'ch-1',
                clock: 'chapter-file-sha',
                revision: fileHash,
                contentHash: fileHash,
                locator: { kind: 'chapter-file', key: 'chapters/ch-1.md' },
              },
            },
          },
        ],
      },
    ],
    totalManuscriptBytes: byteLength,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: 'c'.repeat(64),
  });
}

function makeVisualAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-p1c1-default',
    projectId: PROJ_A.projectId!,
    sha256: 'd'.repeat(64),
    relativePath: 'media/visual/ch-1-scene.png',
    mimeType: 'image/png',
    byteLength: 20480,
    width: 832,
    height: 1216,
    originKind: 'generated',
    parentAssetId: null,
    derivationKind: 'root',
    recipeId: null,
    stylePackId: null,
    sourceHash: null,
    promptFingerprint: null,
    rail: 'general',
    blurOverride: 'auto',
    metadataSource: 'recipe',
    seed: 42,
    deletedAt: null,
    favorite: false,
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...overrides,
  };
}

const createObjectUrlMock = vi.fn((_blob: Blob) => 'blob:p1c1-test');
const revokeObjectUrlMock = vi.fn();
const anchorClickSpy = vi
  .spyOn(HTMLAnchorElement.prototype, 'click')
  .mockImplementation(() => undefined);
const origCreateUrlDesc = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const origRevokeUrlDesc = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectUrlMock });
Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrlMock });

describe('P1 收敛轮 #1 — 前端主路径与状态同步回归测试', () => {
  const initialAppState = useAppStore.getState();

  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    clearCachedWritingRules();
    localStorage.clear();
    document.documentElement.dataset.motion = 'reduced';
    useModalStackStore.setState({ entries: [] });
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(initialAppState, true);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { ...PROJ_A },
    } as never);
    useAppStore.setState({
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
      novelChapters: [
        {
          id: 'ch-1',
          title: '第一章 雪夜',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
      ],
      visualAssets: [],
      visualProposals: [],
      visualAuthoritativeAllowAdult: false,
      visualExportPreflight: null,
      visualExportPreflightLoading: false,
      visualExportPreflightError: null,
    } as never);
    if (typeof Range !== 'undefined') {
      if (typeof Range.prototype.getClientRects !== 'function') {
        Range.prototype.getClientRects = () =>
          ({
            length: 0,
            item: () => null,
            [Symbol.iterator]: function* () {},
          }) as unknown as DOMRectList;
      }
      if (typeof Range.prototype.getBoundingClientRect !== 'function') {
        Range.prototype.getBoundingClientRect = () =>
          ({
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            toJSON: () => ({}),
          }) as DOMRect;
      }
    }
    if (typeof Element !== 'undefined' && typeof Element.prototype.getClientRects !== 'function') {
      Element.prototype.getClientRects = () =>
        ({
          length: 0,
          item: () => null,
          [Symbol.iterator]: function* () {},
        }) as unknown as DOMRectList;
    }
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { onToolEvent: () => () => {} },
      git: { isRepo: vi.fn(async () => false) },
      fs: {
        readFile: vi.fn(async () => '# 第一章 雪夜\n\n测试正文内容。'),
        writeFile: vi.fn(async () => true),
      },
    };
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    anchorClickSpy.mockRestore();
    if (origCreateUrlDesc) Object.defineProperty(URL, 'createObjectURL', origCreateUrlDesc);
    if (origRevokeUrlDesc) Object.defineProperty(URL, 'revokeObjectURL', origRevokeUrlDesc);
  });

  async function clickTopBarEditAction(labelKey: 'topbar.undo' | 'topbar.redo') {
    const editBtn = screen.getByRole('button', { name: translate('zh-CN', 'topbar.menuEdit') });
    fireEvent.mouseDown(editBtn);
    fireEvent.click(editBtn);
    const item = await screen.findByRole('menuitem', {
      name: new RegExp(translate('zh-CN', labelKey)),
    });
    fireEvent.click(item);
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  }

  it('[P1-1] TopBar「编辑 → 撤销 / 重做」真正驱动 Tiptap undo/redo 与原生 <textarea> execCommand，绝不派发 ctrlKey+metaKey 合成事件', async () => {
    const illegalKeyEvents: KeyboardEvent[] = [];
    const keySpy = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.metaKey) illegalKeyEvents.push(e);
    };
    window.addEventListener('keydown', keySpy, true);

    try {
      // 1. Real TiptapEditor undo/redo via TopBar Edit menu
      const tiptapView = render(
        <ClosureFluentProvider>
          <TopBar />
          <TiptapEditor content="<p>初始段落</p>" format="html" editable />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(tiptapView.container.querySelector('.tiptap p')?.textContent).toBe('初始段落');
      });

      // Apply a real ProseMirror history transaction via the H1 toolbar button (<p> -> <h1>)
      const h1Btn = screen.getByRole('button', { name: 'H1' });
      fireEvent.click(h1Btn);
      await waitFor(() => {
        expect(tiptapView.container.querySelector('.tiptap h1')?.textContent).toBe('初始段落');
      });

      // TopBar Edit -> Undo reverts <h1> back to <p>
      await clickTopBarEditAction('topbar.undo');
      await waitFor(() => {
        expect(tiptapView.container.querySelector('.tiptap h1')).toBeNull();
        expect(tiptapView.container.querySelector('.tiptap p')?.textContent).toBe('初始段落');
      });

      // TopBar Edit -> Redo restores <h1>
      await clickTopBarEditAction('topbar.redo');
      await waitFor(() => {
        expect(tiptapView.container.querySelector('.tiptap h1')?.textContent).toBe('初始段落');
      });

      expect(illegalKeyEvents).toHaveLength(0);
      tiptapView.unmount();

      // 2. Native <textarea> undo/redo via document.execCommand
      const origExecCommand = (document as unknown as { execCommand?: unknown }).execCommand;
      const execCommandMock = vi.fn(() => true);
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execCommandMock,
      });

      try {
        render(
          <ClosureFluentProvider>
            <TopBar />
            <textarea className="code-editor-textarea" defaultValue="源码正文" />
          </ClosureFluentProvider>,
        );
        const ta = document.querySelector('.code-editor-textarea') as HTMLTextAreaElement;
        ta.focus();
        await clickTopBarEditAction('topbar.undo');
        expect(execCommandMock).toHaveBeenCalledWith('undo');
        expect(document.activeElement).toBe(ta);

        execCommandMock.mockClear();
        ta.focus();
        await clickTopBarEditAction('topbar.redo');
        expect(execCommandMock).toHaveBeenCalledWith('redo');
        expect(document.activeElement).toBe(ta);
        expect(illegalKeyEvents).toHaveLength(0);
      } finally {
        if (origExecCommand !== undefined) {
          Object.defineProperty(document, 'execCommand', {
            configurable: true,
            writable: true,
            value: origExecCommand,
          });
        } else {
          delete (document as unknown as { execCommand?: unknown }).execCommand;
        }
      }
    } finally {
      window.removeEventListener('keydown', keySpy, true);
    }
  });

  it('[P1-2] ExportDialog 在 wantsVisualBundle 且 visual-export:build-bundle 返回错误或抛错时展示错误并中止导出（不降级无图、不关窗）', async () => {
    const snapshot = makeSnapshot(PROJ_A);
    const captureMock = vi.fn(async () => snapshot);
    const verifyMock = vi.fn(async () => undefined);
    const exportBundleBridge = vi.fn(async () => {
      throw new Error('VISUAL_BUNDLE_CORRUPT_PNG');
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        captureManuscriptExportSnapshot: captureMock,
        assertManuscriptExportSnapshotCurrent: verifyMock,
        writeFile: vi.fn(async () => true),
      },
      project: {
        syncChaptersMeta: vi.fn(async () => ({ ok: true })),
        saveProjectMeta: vi.fn(async () => ({ ok: true })),
      },
      visualStudio: {
        exportVisualPreflight: vi.fn(async () => ({
          checkedAtMs: Date.now(),
          readyToExport: true,
          hasCover: false,
          coverDimensions: null,
          volumeCoverCoverage: { covered: 0, total: 0 },
          chapterIllustrationCount: 0,
          sceneIllustrationCount: 0,
          characterGalleryCount: 0,
          atlasInsertCount: 0,
          redactedHiddenCount: 0,
          estimatedMediaBytes: 0,
          issues: [],
        })),
        exportVisualBundle: exportBundleBridge,
      },
    };

    const onClose = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose} />
      </ClosureFluentProvider>,
    );

    // Enable visuals on Markdown export -> bridge rejects -> visualStudioApi returns { ok: false, error }
    const visualSwitch = screen.getByTestId('export-include-visuals-switch') as HTMLInputElement;
    fireEvent.click(visualSwitch);
    expect(visualSwitch.checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('VISUAL_BUNDLE_CORRUPT_PNG');
    });
    expect(screen.getByRole('alert')).toHaveTextContent(translate('zh-CN', 'export.failed'));
    expect(onClose).not.toHaveBeenCalled();
    expect(createObjectUrlMock).not.toHaveBeenCalled();
    expect(anchorClickSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Direct throw from visualStudioApi.exportVisualBundle on EPUB 3 also aborts cleanly without closing
    const apiSpy = vi
      .spyOn(visualStudioApi, 'exportVisualBundle')
      .mockRejectedValueOnce(new Error('EPUB_WRITER_CRASH'));
    fireEvent.click(screen.getByRole('radio', { name: 'EPUB 3' }));
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('EPUB_WRITER_CRASH');
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(createObjectUrlMock).not.toHaveBeenCalled();
    apiSpy.mockRestore();

    // [P2 #6] Bridge resolving { ok: false } with NO error message on EPUB 3 MUST also abort (never silently degrade)
    exportBundleBridge.mockResolvedValueOnce({ ok: false } as never);
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        translate('zh-CN', 'export.errors.unknown'),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(createObjectUrlMock).not.toHaveBeenCalled();

    // Author unchecks visuals and switches back to MD -> plain-text export succeeds cleanly
    fireEvent.click(screen.getByRole('radio', { name: 'MD' }));
    fireEvent.click(screen.getByTestId('export-include-visuals-switch'));
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(createObjectUrlMock).toHaveBeenCalledTimes(1);
  });

  it('[P1-3] PublishBundleWorkspace 按分轨解析 publicOnlyRedaction 与 exportScope（保护 adult_native_r18 与 dual_track_hybrid）并本地化 issue.code', async () => {
    const preflightBridge = vi.fn(async () => ({
      checkedAtMs: Date.now(),
      readyToExport: false,
      hasCover: false,
      coverDimensions: null,
      volumeCoverCoverage: { covered: 0, total: 0 },
      chapterIllustrationCount: 1,
      sceneIllustrationCount: 0,
      characterGalleryCount: 0,
      atlasInsertCount: 0,
      redactedHiddenCount: 0,
      estimatedMediaBytes: 1024,
      issues: [
        {
          code: 'missing_book_cover',
          severity: 'warning',
          subjectKind: 'project',
          subjectId: 'book_cover',
          messageZh: '仅中文旧回退说明',
          blocking: false,
        },
        {
          code: 'unmapped_custom_issue_code',
          severity: 'info',
          subjectKind: 'project',
          subjectId: 'custom',
          messageZh: '未映射键保留中文回退',
          blocking: false,
        },
      ],
    }));
    const bundleBridge = vi.fn(async () => ({
      ok: true,
      format: 'epub3',
      mimeType: 'application/epub+zip',
      suggestedFileName: '霜雪纪.epub',
      embeddedAssetCount: 1,
      bytesBase64: 'UEsDBBQ=',
    }));

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: { readFile: vi.fn(async () => '# 第一章 雪夜\n\n测试正文。') },
      visualStudio: {
        exportVisualPreflight: preflightBridge,
        exportVisualBundle: bundleBridge,
      },
    };

    const adultSceneAsset = makeVisualAsset({
      assetId: 'asset-ch-1-r18',
      relativePath: 'media/visual/ch-1-adult.png',
      rail: 'adult_only',
    });
    useAppStore.setState({ visualAssets: [adultSceneAsset] });

    const tZh = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);

    // Case A: public_serialized locks exportScope='public_only' & publicOnlyRedaction=true & excludes adult_only asset
    setCachedWritingRules(
      PROJ_A.path,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
    );
    const ui = render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJ_A.projectId!} projectPath={PROJ_A.path} t={tZh} />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('vs-publish-dual-track-guard')).toBeNull();
    expect(screen.queryByTestId('vs-publish-r18-native-badge')).toBeNull();

    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(preflightBridge).toHaveBeenCalledTimes(1));
    expect(preflightBridge.mock.calls[0]?.[0]).toMatchObject({
      exportScope: 'public_only',
      visualOptions: { publicOnlyRedaction: true },
    });
    expect(
      (preflightBridge.mock.calls[0]?.[0] as { bindings?: { chapterIllustrations?: unknown[] } })
        .bindings?.chapterIllustrations,
    ).toBeUndefined();

    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() => expect(bundleBridge).toHaveBeenCalledTimes(1));
    expect(bundleBridge.mock.calls[0]?.[0]).toMatchObject({
      exportScope: 'public_only',
      visualOptions: { publicOnlyRedaction: true },
    });

    // Case B: adult_native_r18 defaults to full_archive & publicOnlyRedaction=false & keeps adult_only illustration
    preflightBridge.mockClear();
    bundleBridge.mockClear();
    act(() => {
      setCachedWritingRules(
        PROJ_A.path,
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
      );
    });
    expect(await screen.findByTestId('vs-publish-r18-native-badge')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(preflightBridge).toHaveBeenCalledTimes(1));
    expect(preflightBridge.mock.calls[0]?.[0]).toMatchObject({
      exportScope: 'full_archive',
      visualOptions: { publicOnlyRedaction: false },
      bindings: {
        chapterIllustrations: [
          expect.objectContaining({
            chapterId: 'ch-1',
            asset: expect.objectContaining({ assetId: 'asset-ch-1-r18', adultOnly: true }),
          }),
        ],
      },
    });

    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() => expect(bundleBridge).toHaveBeenCalledTimes(1));
    expect(bundleBridge.mock.calls[0]?.[0]).toMatchObject({
      exportScope: 'full_archive',
      visualOptions: { publicOnlyRedaction: false },
    });

    // Case C: dual_track_hybrid defaults to public_only and switches cleanly to full_archive
    preflightBridge.mockClear();
    bundleBridge.mockClear();
    act(() => {
      setCachedWritingRules(
        PROJ_A.path,
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
      );
    });
    const dualGuard = await screen.findByTestId('vs-publish-dual-track-guard');
    expect(within(dualGuard).getByTestId('vs-publish-scope-public-only')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() => expect(bundleBridge).toHaveBeenCalledTimes(1));
    expect(bundleBridge.mock.calls[0]?.[0]).toMatchObject({
      exportScope: 'public_only',
      visualOptions: { publicOnlyRedaction: true },
    });

    fireEvent.click(screen.getByTestId('vs-publish-scope-full-archive'));
    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(preflightBridge).toHaveBeenCalledTimes(1));
    expect(preflightBridge.mock.calls[0]?.[0]).toMatchObject({
      exportScope: 'full_archive',
      visualOptions: { publicOnlyRedaction: false },
    });

    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() => expect(bundleBridge).toHaveBeenCalledTimes(2));
    expect(bundleBridge.mock.calls[1]?.[0]).toMatchObject({
      exportScope: 'full_archive',
      visualOptions: { publicOnlyRedaction: false },
    });

    // Case D: visualAuthoritativeAllowAdult fallback unlocks dual-track toggle when rules are uncached
    act(() => {
      clearCachedWritingRules();
      useAppStore.setState({ visualAuthoritativeAllowAdult: true });
    });
    expect(await screen.findByTestId('vs-publish-dual-track-guard')).toBeInTheDocument();

    // Case E: Issue localization prefers export.visual.issues.<code> in en-US and falls back to messageZh when unmapped
    const tEn = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);
    ui.rerender(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJ_A.projectId!} projectPath={PROJ_A.path} t={tEn} />
      </ClosureFluentProvider>,
    );
    const reportEl = screen.getByTestId('vs-export-preflight-report');
    expect(reportEl.textContent).toContain(
      translate('en-US', 'export.visual.issues.missing_book_cover'),
    );
    expect(reportEl.textContent).not.toContain('仅中文旧回退说明');
    expect(reportEl.textContent).toContain('未映射键保留中文回退');
  });

  it('[P2-4] autoSaveSlice 在项目切换（runProjectResets）时重置 saveStatus 与 lastSavedAt 并保留 autoSaveEnabled', () => {
    useAppStore.getState().setAutoSaveEnabled(false);
    useAppStore.getState().setSaveStatus('error');
    useAppStore.getState().setLastSavedAt(1763640000000);
    expect(useAppStore.getState().saveStatus).toBe('error');
    expect(useAppStore.getState().lastSavedAt).toBe(1763640000000);

    runProjectResets();

    expect(useAppStore.getState().saveStatus).toBe('idle');
    expect(useAppStore.getState().lastSavedAt).toBeNull();
    expect(useAppStore.getState().autoSaveEnabled).toBe(false);
  });

  it('[P2-5] CraftPage 切换 currentProject.projectId 时自动重拉新项目的材料名映射', async () => {
    const listMaterialsMock = vi.fn(async (input: { scope: string; projectId?: string }) => {
      if (input.scope === 'global') {
        return [{ materialId: 'mat-global', name: '全局技法', status: 'ready' }];
      }
      if (input.projectId === PROJ_A.projectId) {
        return [{ materialId: 'mat-a', name: '甲书材料', status: 'ready' }];
      }
      if (input.projectId === PROJ_B.projectId) {
        return [{ materialId: 'mat-b', name: '乙书材料', status: 'ready' }];
      }
      return [];
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      craft: {
        craftCardList: vi.fn(async () => []),
        craftCardGet: vi.fn(async () => null),
        craftMergeReviewList: vi.fn(async () => []),
        craftTermList: vi.fn(async () => []),
        craftDistillStatus: vi.fn(async () => []),
        onCraftDistillProgress: () => () => {},
        listDocs: vi.fn(async () => ({ docs: [] })),
        listSkills: vi.fn(async () => ({ skills: [] })),
        listPacks: vi.fn(async () => ({ packs: [] })),
      },
      assets: { listMaterials: listMaterialsMock },
    };

    useAppStore.setState({
      currentProject: { ...PROJ_A },
      activePage: 'craft',
      craftCardsLoaded: true,
      craftTermsLoaded: true,
      craftMergeReviewsLoaded: true,
      craftDistillLedgersLoaded: true,
      craftMaterialNamesLoadedForProjectId: null,
      craftMaterialNames: {},
    } as never);

    render(
      <ClosureFluentProvider>
        <CraftPage />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(useAppStore.getState().craftMaterialNamesLoadedForProjectId).toBe(PROJ_A.projectId);
      expect(useAppStore.getState().craftMaterialNames['mat-a']).toBe('甲书材料');
    });

    act(() => {
      useAppStore.setState({ currentProject: { ...PROJ_B } });
    });

    await waitFor(() => {
      expect(useAppStore.getState().craftMaterialNamesLoadedForProjectId).toBe(PROJ_B.projectId);
      expect(useAppStore.getState().craftMaterialNames['mat-b']).toBe('乙书材料');
    });
  });

  it('[Review P2 #3] TopBar 菜单取消（Esc）或点击非编辑项后清理 menuTriggerPrevActiveRef，不误作用陈旧焦点', async () => {
    const origExecCommand = (document as unknown as { execCommand?: unknown }).execCommand;
    const execCommandMock = vi.fn(() => true);
    const undoFieldMock = vi.fn();
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommandMock,
    });
    useAppStore.setState({ undoField: undoFieldMock } as never);

    try {
      render(
        <ClosureFluentProvider>
          <TopBar />
          <textarea data-testid="ta-a" defaultValue="A" />
          <textarea data-testid="ta-b" defaultValue="B" />
          <button type="button" data-testid="plain-btn">
            Plain
          </button>
        </ClosureFluentProvider>,
      );

      const taA = screen.getByTestId('ta-a') as HTMLTextAreaElement;
      const taB = screen.getByTestId('ta-b') as HTMLTextAreaElement;
      const plainBtn = screen.getByTestId('plain-btn') as HTMLButtonElement;
      const editBtn = screen.getByRole('button', { name: translate('zh-CN', 'topbar.menuEdit') });

      // 1. Focus textarea A -> open Edit menu via mouse -> press Escape on menuitem to cancel
      taA.focus();
      fireEvent.mouseDown(editBtn);
      fireEvent.click(editBtn);
      const undoItemCancel = await screen.findByRole('menuitem', {
        name: new RegExp(translate('zh-CN', 'topbar.undo')),
      });
      fireEvent.keyDown(undoItemCancel, { key: 'Escape' });
      await waitFor(() => {
        expect(
          screen.queryByRole('menuitem', { name: new RegExp(translate('zh-CN', 'topbar.undo')) }),
        ).toBeNull();
      });

      // 2. Focus textarea B -> open Edit menu via keyboard (no mouseDown) -> click Undo -> MUST target textarea B, NOT stale A!
      taB.focus();
      fireEvent.click(editBtn);
      const undoItem1 = await screen.findByRole('menuitem', {
        name: new RegExp(translate('zh-CN', 'topbar.undo')),
      });
      fireEvent.click(undoItem1);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      expect(execCommandMock).toHaveBeenCalledWith('undo');
      expect(document.activeElement).toBe(taB);

      // 3. Focus textarea A -> open View menu -> click non-edit item (Theme Light) -> wait 2 rAFs -> focus plain button -> keyboard-open Edit -> Undo falls back to store.undoField(), NOT stale A!
      execCommandMock.mockClear();
      taA.focus();
      const viewBtn = screen.getByRole('button', { name: translate('zh-CN', 'topbar.menuView') });
      fireEvent.mouseDown(viewBtn);
      fireEvent.click(viewBtn);
      const themeLightItem = await screen.findByRole('menuitem', {
        name: new RegExp(translate('zh-CN', 'topbar.themeLight')),
      });
      fireEvent.click(themeLightItem);
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))),
      );

      plainBtn.focus();
      fireEvent.click(editBtn);
      const undoItem2 = await screen.findByRole('menuitem', {
        name: new RegExp(translate('zh-CN', 'topbar.undo')),
      });
      fireEvent.click(undoItem2);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      expect(execCommandMock).not.toHaveBeenCalled();
      expect(undoFieldMock).toHaveBeenCalledTimes(1);
    } finally {
      if (origExecCommand !== undefined) {
        Object.defineProperty(document, 'execCommand', {
          configurable: true,
          writable: true,
          value: origExecCommand,
        });
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('[Review P2 #4] PublishBundleWorkspace.handleExportPoster 等待冷缓存 writingRules 解析后再决定 adult_only 头像过滤与 publicOnlyRedaction', async () => {
    let resolveRules!: (value: ReturnType<typeof createDefaultWritingRulesConfig>) => void;
    const rulesPromise = new Promise<ReturnType<typeof createDefaultWritingRulesConfig>>(
      (resolve) => {
        resolveRules = resolve;
      },
    );
    const publishExportPosterMock = vi.fn(async () => ({
      ok: true,
      packId: 'poster-r18-1',
      outputPath: `${PROJ_A.path}/exports/poster.png`,
      redactedSecretCount: 0,
    }));

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      setting: { loadWritingRules: vi.fn(() => rulesPromise) },
      visualStudio: { publishExportPoster: publishExportPosterMock },
    };

    const adultAvatar = makeVisualAsset({
      assetId: 'asset-char-adult-avatar',
      relativePath: 'media/visual/char-lin-r18.png',
      rail: 'adult_only',
    });
    useAppStore.setState({
      visualAssets: [adultAvatar],
      creativeFields: {
        asset_cards: [{ id: 'char-lin', type: 'character', name: '林晚照', aliases: [] }],
      },
    } as never);

    const tZh = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace
          projectId={PROJ_A.projectId!}
          projectPath={PROJ_A.path}
          studioUses={[
            {
              assetId: 'asset-char-adult-avatar',
              target: { kind: 'character-avatar', subjectId: 'char-lin' },
            } as never,
          ]}
          t={tZh}
        />
      </ClosureFluentProvider>,
    );

    // Click Export Poster BEFORE cold-cache writingRules.read settles
    fireEvent.click(screen.getByTestId('vs-export-poster-btn'));
    expect(publishExportPosterMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveRules(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
      );
    });

    await waitFor(() => expect(publishExportPosterMock).toHaveBeenCalledTimes(1));
    expect(publishExportPosterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        spec: expect.objectContaining({ publicOnlyRedaction: false }),
        slots: [
          expect.objectContaining({
            subjectId: 'char-lin',
            assetId: 'asset-char-adult-avatar',
            avatarMode: 'authored',
          }),
        ],
      }),
    );
  });
});
