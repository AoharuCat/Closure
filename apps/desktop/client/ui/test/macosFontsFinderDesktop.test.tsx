import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DocParserV2View,
  ExternalOpenPayload,
  ImportedFont,
  MaterialSummary,
  PowerMonitorEventType,
  SystemFontEntry,
} from '@closure/shared-contracts';
import { DEFAULT_DOC_PARSER_V2_SETTINGS } from '@closure/shared-contracts';
import { ProjectTree } from '../src/features/project-tree/ProjectTree';
import { FileTabBar } from '../src/features/editor/FileTabBar';
import { AssetsDetailPane } from '../src/features/assets/AssetsDetailPane';
import { MaterialRow } from '../src/features/materials/MaterialRow';
import { AppearanceSettingsPage } from '../src/shared/components/settings/AppearanceSettingsPage';
import {
  CHINESE_FONT_PRESETS,
  MACOS_CHINESE_FONT_PRESETS,
  buildMergedFontOptions,
  formatSystemFontCssValue,
  getPlatformChineseFontPresets,
  hasTtcFontDataUrl,
  injectImportedFonts,
  isTtcFontError,
} from '../src/shared/components/settings/fonts';
import {
  EXPORT_CJK_SERIF_FONT_STACK,
  EXPORT_MONOSPACE_FONT_STACK,
  buildDocxPackage,
  buildPdfHtmlManuscript,
} from '../src/shared/export/exportBuilder';
import { buildEpub3FallbackPackage } from '../src/shared/components/ExportDialog';
import { COVER_FONT_FAMILIES } from '../src/features/editor/visualAssets/studio/CoverStudioPanel';
import {
  MineruConfigSection,
  seedMineruDraft,
} from '../src/features/research-settings/MineruConfigSection';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  CLOSURE_EXTERNAL_OPEN_DOM_EVENT,
  CLOSURE_POWER_DOM_EVENT,
  classifyExternalOpenPayload,
  getLastPowerEventSnapshot,
  resetDesktopSystemEventsForTests,
} from '../src/shared/hooks/useDesktopSystemEvents';
import { resetWindowMaterialStateForTests } from '../src/shared/hooks/useWindowMaterialState';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';
import { SUPPORTED_LOCALES } from '../src/shared/i18n/locales';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

function makeMineruView(overrides?: Partial<DocParserV2View>): DocParserV2View {
  return {
    version: 2,
    revision: 'absent',
    ...structuredClone(DEFAULT_DOC_PARSER_V2_SETTINGS),
    onlineApiKey: '',
    onlineApiKeySet: false,
    keyProtection: 'available',
    readiness: 'local-runtime-not-ready',
    ...overrides,
  };
}

function makeAppearanceProps(overrides?: Partial<Parameters<typeof AppearanceSettingsPage>[0]>) {
  return {
    t: tZh,
    theme: 'light' as const,
    setTheme: vi.fn(),
    editorLineHeight: 1.75,
    setEditorLineHeight: vi.fn(),
    readingFontFamily: '',
    setReadingFontFamily: vi.fn(),
    readingFontWeight: 400,
    setReadingFontWeight: vi.fn(),
    readingFontScale: 1,
    setReadingFontScale: vi.fn(),
    resetReadingPreferences: vi.fn(),
    wallpaperUrl: '',
    setWallpaperUrl: vi.fn(),
    wallpaperOpacity: 0.3,
    setWallpaperOpacity: vi.fn(),
    wallpaperFrostBlur: 0,
    setWallpaperFrostBlur: vi.fn(),
    interfaceScale: 1,
    setInterfaceScale: vi.fn(),
    ...overrides,
  };
}

describe('macOS Wave B3: Finder/Explorer, System Fonts & .ttc, Export/Cover Font Stacks, MinerU Guidance & Desktop System Events', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetWindowMaterialStateForTests();
    resetDesktopSystemEventsForTests();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useToastStore.setState({ toasts: [] });
    useModalStackStore.setState({ entries: [] } as never);
    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
      confirmChoiceResolve: null,
    });
    useAppStore.setState(origAppState, true);
    document.getElementById('orison-imported-fonts')?.remove();
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    vi.unstubAllGlobals();
  });

  describe('1. Dynamic 10-locale Finder vs Explorer switching across UI entry points', () => {
    it('switches ProjectTree & FileTabBar context menu labels dynamically between darwin (Finder) and win32 (Explorer)', async () => {
      const showItemInFolder = vi.fn();
      const openPath = vi.fn();
      const readDirectory = vi.fn(async () => [
        { name: 'chapter-1.md', path: '/chapter-1.md', isDir: false },
      ]);

      let activePlatform = 'darwin';
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: {
          get platform() {
            return activePlatform;
          },
          showItemInFolder,
          openPath,
        },
        fs: { readDirectory },
        project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
      };

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'p-finder',
          name: '测试作品',
          path: '/Users/author/Book',
          type: 'novel',
        },
      } as never);
      // Set openFiles after currentProject change so registerProjectReset does not clear them
      useAppStore.setState({
        openFiles: [
          {
            id: 'tab-1',
            path: '/Users/author/Book/chapter-1.md',
            name: 'chapter-1.md',
            content: '# 第一章',
            savedContent: '# 第一章',
            kind: 'text',
          },
        ],
        activeFilePath: '/Users/author/Book/chapter-1.md',
      } as never);

      const { rerender } = render(
        <ClosureFluentProvider>
          <ProjectTree />
          <FileTabBar />
        </ClosureFluentProvider>,
      );

      const tree = await screen.findByRole('tree');
      const treeNode = await within(tree).findByText('chapter-1.md');
      fireEvent.contextMenu(treeNode);
      const macTreeReveal = await screen.findByRole('menuitem', {
        name: tZh('contextMenu.openInFinder'),
      });
      expect(macTreeReveal).toBeInTheDocument();
      fireEvent.click(macTreeReveal);
      expect(showItemInFolder).toHaveBeenCalledWith('/Users/author/Book/chapter-1.md');

      // FileTabBar context menu on darwin
      const fileTab = screen.getByRole('tab');
      fireEvent.contextMenu(fileTab);
      const macTabReveal = await screen.findByRole('menuitem', {
        name: tZh('fileEditor.showInFinder'),
      });
      expect(macTabReveal).toBeInTheDocument();
      fireEvent.click(macTabReveal);
      expect(showItemInFolder).toHaveBeenCalledTimes(2);

      // Dynamically switch to win32 in the exact same runtime
      activePlatform = 'win32';
      useAppStore.setState({ resolvedLocale: 'en-US' } as never);
      rerender(
        <ClosureFluentProvider>
          <ProjectTree />
          <FileTabBar />
        </ClosureFluentProvider>,
      );

      const treeAfter = await screen.findByRole('tree');
      const treeNodeAfter = await within(treeAfter).findByText('chapter-1.md');
      fireEvent.contextMenu(treeNodeAfter);
      expect(
        await screen.findByRole('menuitem', { name: tEn('contextMenu.openInExplorer') }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: tEn('contextMenu.openInFinder') })).toBeNull();

      const fileTabAfter = screen.getByRole('tab');
      fireEvent.contextMenu(fileTabAfter);
      expect(
        await screen.findByRole('menuitem', { name: tEn('fileEditor.showInExplorer') }),
      ).toBeInTheDocument();
    });

    it('switches AssetsDetailPane & MaterialRow reveal labels dynamically between darwin and win32 and covers all 10 locales', () => {
      let activePlatform = 'darwin';
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: {
          get platform() {
            return activePlatform;
          },
        },
      };

      const dummyAsset = {
        assetId: 'asset-1',
        assetName: 'Hero Portrait',
        assetGroup: 'character',
        summary: '',
        relativePath: 'assets/hero.png',
        absolutePath: '/Users/author/Book/assets/hero.png',
        assetStatus: 'active',
        updatedAt: Date.now(),
        rail: 'general',
        blurOverride: 'auto',
      } as never;

      const dummyMaterial = {
        materialId: 'mat-1',
        name: 'Reference.pdf',
        format: 'pdf',
        medium: 'other',
        tier: 'unspecified',
        sourcePath: '/Users/author/Book/materials/Reference.pdf',
        status: 'ready',
        parseNotes: [],
        scanned: false,
        nonUtf8: false,
        charCount: 1200,
        chapterCount: 1,
        chapterConfidence: 'high',
        chapterMethod: 'none',
        ingestedAt: new Date().toISOString(),
      } as unknown as MaterialSummary;

      const detailProps = {
        asset: dummyAsset,
        allAssets: [dummyAsset],
        detail: null,
        detailLoading: false,
        detailError: null,
        editName: 'Hero Portrait',
        editGroup: 'character',
        editSummary: '',
        groupOptions: ['character'],
        linkedLandmark: null,
        atlasActionBusy: false,
        hasProjectPath: true,
        blurShieldActive: false,
        extractedMeta: null,
        extractMetaBusy: false,
        t: tZh,
        resolveSubjectLabel: () => '',
        renderThumb: () => <div data-testid="thumb" />,
        onChangeName: vi.fn(),
        onChangeGroup: vi.fn(),
        onChangeSummary: vi.fn(),
        onClose: vi.fn(),
        onSave: vi.fn(),
        onShowInFolder: vi.fn(),
        onRequestSafeDelete: vi.fn(),
        onSetAsAtlasBase: vi.fn(),
        onOpenBindLandmark: vi.fn(),
        onExtractMetadata: vi.fn(),
        onCopySha: vi.fn(),
        onSelectRelatedAsset: vi.fn(),
        onJumpBacklink: vi.fn(),
        onUnbindBacklink: vi.fn(),
      };

      useAppStore.setState({ resolvedLocale: 'zh-CN' } as never);
      const { container, rerender } = render(
        <ClosureFluentProvider>
          <AssetsDetailPane {...detailProps} />
          <MaterialRow
            row={dummyMaterial}
            expanded={false}
            busy={false}
            distill={null}
            onOpenDerived={vi.fn()}
            onReveal={vi.fn()}
            onToggleProvenance={vi.fn()}
            onReingest={vi.fn()}
            onDistill={vi.fn()}
            onOpenCraft={vi.fn()}
            onDecon={vi.fn()}
            onDelete={vi.fn()}
          />
        </ClosureFluentProvider>,
      );

      const detailPane = screen.getByTestId('asset-detail-pane');
      const materialRowEl = container.querySelector('[data-material-id="mat-1"]') as HTMLElement;
      expect(materialRowEl).not.toBeNull();
      expect(
        within(detailPane).getByRole('button', { name: tZh('assets.showInFinder') }),
      ).toBeInTheDocument();
      const moreMenuTrigger = materialRowEl.querySelector(
        '[data-materials-more-menu="true"]',
      ) as HTMLElement;
      expect(moreMenuTrigger).not.toBeNull();
      fireEvent.click(moreMenuTrigger);
      expect(
        screen.getByRole('menuitem', { name: tZh('materials.action.revealInFinder') }),
      ).toBeInTheDocument();
      fireEvent.click(moreMenuTrigger);

      activePlatform = 'win32';
      rerender(
        <ClosureFluentProvider>
          <AssetsDetailPane {...detailProps} />
          <MaterialRow
            row={dummyMaterial}
            expanded={false}
            busy={false}
            distill={null}
            onOpenDerived={vi.fn()}
            onReveal={vi.fn()}
            onToggleProvenance={vi.fn()}
            onReingest={vi.fn()}
            onDistill={vi.fn()}
            onOpenCraft={vi.fn()}
            onDecon={vi.fn()}
            onDelete={vi.fn()}
          />
        </ClosureFluentProvider>,
      );

      expect(
        within(detailPane).getByRole('button', { name: tZh('assets.showInFolder') }),
      ).toBeInTheDocument();
      fireEvent.click(
        materialRowEl.querySelector('[data-materials-more-menu="true"]') as HTMLElement,
      );
      expect(
        screen.getByRole('menuitem', { name: tZh('materials.action.revealDerived') }),
      ).toBeInTheDocument();

      // Verify all 10 locales resolve every new Wave B3 key cleanly (zero raw key leaks)
      const waveB3Keys = [
        'contextMenu.openInFinder',
        'fileEditor.showInFinder',
        'assets.showInFinder',
        'assets.showInFinderTooltip',
        'materials.action.revealInFinder',
        'settings.fontGroupPresets',
        'settings.fontGroupSystem',
        'settings.fontGroupImported',
        'settings.fontImportTtcUnsupported',
        'researchSettings.mineruMacosNoticeTitle',
        'researchSettings.mineruMacosNoticeBody',
        'desktopEvents.externalOpenSandboxBlocked',
        'desktopEvents.vpackConfirmMessage',
        'desktopEvents.powerResumedNotice',
      ];
      for (const locale of SUPPORTED_LOCALES) {
        for (const key of waveB3Keys) {
          const val = translate(locale, key, { name: 'demo.vpack', target: 'settings' });
          expect(val).not.toBe(key);
          expect(val.trim().length).toBeGreaterThan(0);
          expect(val).not.toContain('{name}');
          expect(val).not.toContain('{target}');
        }
      }
    });
  });

  describe('2. macOS CJK font presets, listSystemFonts loading/unmount race guard & .ttc protection', () => {
    it('includes macOS native CJK presets, prioritizes platform order, deduplicates system fonts, and blocks .ttc @font-face injection', () => {
      const macFamilies = MACOS_CHINESE_FONT_PRESETS.map((p) => p.family);
      expect(macFamilies).toEqual(
        expect.arrayContaining([
          'PingFang SC',
          'Hiragino Sans GB',
          'Songti SC',
          'Kaiti SC',
          'Heiti SC',
          'Baoli SC',
          'Yuanti SC',
        ]),
      );
      expect(CHINESE_FONT_PRESETS.some((p) => p.family === 'PingFang SC')).toBe(true);
      expect(getPlatformChineseFontPresets('darwin')[0]?.family).toBe('PingFang SC');
      expect(getPlatformChineseFontPresets('win32')[0]?.family).toBe('Microsoft YaHei');

      expect(formatSystemFontCssValue({ family: 'Menlo', monospace: true })).toBe(
        '"Menlo", monospace',
      );
      expect(formatSystemFontCssValue({ family: 'Helvetica Neue', monospace: false })).toBe(
        '"Helvetica Neue", sans-serif',
      );
      expect(formatSystemFontCssValue({ family: 'Bad\nFont' })).toBeNull();

      expect(isTtcFontError({ code: 'FONT_TTC_UNSUPPORTED' })).toBe(true);
      expect(isTtcFontError(new Error('FONT_IMPORT_TTC_UNSUPPORTED: PingFang.otc (.otc)'))).toBe(
        true,
      );
      expect(isTtcFontError(new Error('Unsupported .ttc TrueType Collection'))).toBe(true);
      expect(isTtcFontError(new Error('network error'))).toBe(false);

      const ttcFont: ImportedFont = {
        family: 'PingFang.ttc',
        dataUrl: 'data:font/collection;base64,AAAA',
      };
      const woffFont: ImportedFont = {
        family: 'CustomSerif',
        dataUrl: 'data:font/woff2;base64,AAAA',
      };
      expect(hasTtcFontDataUrl(ttcFont)).toBe(true);
      expect(hasTtcFontDataUrl(woffFont)).toBe(false);

      injectImportedFonts([ttcFont, woffFont]);
      const styleEl = document.getElementById('orison-imported-fonts');
      expect(styleEl?.textContent).toContain('CustomSerif');
      expect(styleEl?.textContent).not.toContain('font/collection');
      expect(styleEl?.textContent).not.toContain('PingFang.ttc');

      const merged = buildMergedFontOptions({
        presets: getPlatformChineseFontPresets('darwin'),
        systemFonts: [
          { family: 'PingFang SC', cjk: true },
          { family: 'Menlo', monospace: true },
          { family: 'Tsukushi A Round Gothic', displayName: '筑紫A丸ゴシック', cjk: true },
        ],
        importedFonts: [ttcFont, woffFont],
        probeInstalled: () => false,
      });
      // PingFang SC matched into presets and NOT duplicated into systemOptions
      expect(merged.presetOptions.map((o) => o.label)).toEqual(['苹方']);
      expect(merged.systemOptions.map((o) => o.label)).toEqual(['筑紫A丸ゴシック', 'Menlo']);
      expect(merged.importedOptions.map((o) => o.label)).toEqual(['CustomSerif']);
    });

    it('loads listSystemFonts with unmount race guard and surfaces 10-locale .ttc warning on rejection or collection payload', async () => {
      let resolveDeferredFonts: ((fonts: SystemFontEntry[]) => void) | null = null;
      const listSystemFonts = vi.fn(
        () =>
          new Promise<SystemFontEntry[]>((resolve) => {
            resolveDeferredFonts = resolve;
          }),
      );
      const importFonts = vi.fn();

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
        settings: {
          listImportedFonts: vi.fn(async () => []),
          listSystemFonts,
          importFonts,
          loadUserPreferences: vi.fn(async () => ({})),
          saveUserPreferences: vi.fn(async () => {}),
        },
      };

      const { unmount } = render(
        <ClosureFluentProvider>
          <AppearanceSettingsPage {...makeAppearanceProps()} />
        </ClosureFluentProvider>,
      );

      expect(listSystemFonts).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('font-picker-loading')).toHaveTextContent(
        tZh('settings.fontSystemLoading'),
      );
      expect(screen.getByTestId('font-picker-hint')).toHaveTextContent(
        tZh('settings.fontImportFormatHint'),
      );

      // Unmount before listSystemFonts resolves -> late resolution MUST NOT throw or warn
      unmount();
      await act(async () => {
        resolveDeferredFonts?.([{ family: 'Menlo', monospace: true }]);
        await Promise.resolve();
      });

      // Remount with resolved system fonts and test .ttc rejection error + .ttc dataUrl filtering
      listSystemFonts.mockResolvedValue([
        { family: 'PingFang SC', cjk: true },
        { family: 'SF Pro Text' },
      ]);
      importFonts.mockRejectedValueOnce(
        Object.assign(new Error('TrueType Collection (.ttc) is unsupported'), {
          code: 'FONT_TTC_UNSUPPORTED',
        }),
      );

      render(
        <ClosureFluentProvider>
          <AppearanceSettingsPage {...makeAppearanceProps()} />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(screen.queryByTestId('font-picker-loading')).toBeNull();
      });

      fireEvent.click(screen.getByRole('button', { name: tZh('settings.fontImport') }));
      const notice = await screen.findByTestId('font-picker-notice');
      expect(notice.textContent).toContain('.ttc');
      expect(notice.textContent).toBe(tZh('settings.fontImportTtcUnsupported'));

      // Also verify returned array containing a .ttc data:font/collection entry triggers warning and skips injection
      importFonts.mockResolvedValueOnce([
        { family: 'STHeiti.ttc', dataUrl: 'data:font/collection;base64,AAAA' },
      ]);
      fireEvent.click(screen.getByRole('button', { name: tZh('settings.fontImport') }));
      await waitFor(() => {
        expect(screen.getByTestId('font-picker-notice').textContent).toBe(
          tZh('settings.fontImportTtcUnsupported'),
        );
      });
      expect(document.getElementById('orison-imported-fonts')?.textContent ?? '').not.toContain(
        'font/collection',
      );
    });
  });

  describe('3. Export & Cover cross-platform macOS font stacks', () => {
    it('treats ko-KR as CJK, includes macOS CJK & cross-platform monospace stacks in PDF/EPUB, and emits w:eastAsia in DOCX', () => {
      const sampleChapters = [
        {
          id: 'ch-1',
          title: '제1장 새벽',
          body: '한국어 본문 `inlineCode()` 테스트.',
        },
      ];

      const koPdfHtml = buildPdfHtmlManuscript({
        title: '서울의 밤',
        chapters: sampleChapters,
        locale: 'ko-KR',
      });
      expect(koPdfHtml).toContain('text-indent: 2em');
      expect(koPdfHtml).toContain('Songti TC');
      expect(koPdfHtml).toContain('Hiragino Mincho ProN');
      expect(koPdfHtml).toContain('PingFang SC');
      expect(koPdfHtml).toContain('AppleMyungjo');
      expect(koPdfHtml).toContain(EXPORT_CJK_SERIF_FONT_STACK);
      expect(koPdfHtml).toContain(EXPORT_MONOSPACE_FONT_STACK);
      expect(koPdfHtml).toContain("'SF Mono', Menlo, Consolas, monospace");

      const enPdfHtml = buildPdfHtmlManuscript({
        title: 'English Novel',
        chapters: [{ title: 'Chapter 1', body: 'Hello `world`' }],
        locale: 'en-US',
      });
      expect(enPdfHtml).toContain('text-indent: 0');
      expect(enPdfHtml).toContain('PingFang SC');

      const docxZh = new TextDecoder().decode(
        buildDocxPackage([{ title: '第一章', body: '正文 `code()` 示例' }], { locale: 'zh-CN' }),
      );
      expect(docxZh).toContain('w:eastAsia="Songti SC"');
      expect(docxZh).toContain('w:eastAsia="PingFang SC"');
      expect(docxZh).toContain('w:ascii="Menlo"');
      expect(docxZh).not.toContain('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');

      const docxKo = new TextDecoder().decode(
        buildDocxPackage(sampleChapters, { locale: 'ko-KR' }),
      );
      expect(docxKo).toContain('w:eastAsia="AppleMyungjo"');
      expect(docxKo).toContain('w:eastAsia="Apple SD Gothic Neo"');

      const docxJa = new TextDecoder().decode(
        buildDocxPackage([{ title: '第一章', body: '日本語本文' }], { locale: 'ja-JP' }),
      );
      expect(docxJa).toContain('w:eastAsia="Hiragino Mincho ProN"');

      const epubRaw = new TextDecoder().decode(
        buildEpub3FallbackPackage({
          title: '雨夜故事',
          chapters: [{ title: '第一章', body: '中文正文与 `代码`' }],
          locale: 'zh-CN',
        }),
      );
      expect(epubRaw).toContain('PingFang SC');
      expect(epubRaw).toContain('Songti SC');
      expect(epubRaw).toContain("'SF Mono', Menlo, Consolas, monospace");

      // CoverStudioPanel presets include macOS native CJK fallbacks across all 3 styles
      expect(COVER_FONT_FAMILIES.xianxia).toContain('Songti SC');
      expect(COVER_FONT_FAMILIES.xianxia).toContain('Hiragino Mincho ProN');
      expect(COVER_FONT_FAMILIES.modern).toContain('PingFang SC');
      expect(COVER_FONT_FAMILIES.modern).toContain('Hiragino Sans GB');
      expect(COVER_FONT_FAMILIES.romance).toContain('Kaiti SC');
      expect(COVER_FONT_FAMILIES.romance).toContain('PingFang SC');
    });
  });

  describe('4. MineruConfigSection macOS guidance & dead-path prevention', () => {
    it('shows 10-locale Apple Vision / Online API guidance on darwin, disables Windows/CUDA local options, and switches to online on click', () => {
      let activePlatform = 'darwin';
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: {
          get platform() {
            return activePlatform;
          },
        },
      };

      const initialDraft = seedMineruDraft(makeMineruView({ mode: 'local' }))!;
      const onChange = vi.fn();

      const { rerender } = render(
        <ClosureFluentProvider>
          <MineruConfigSection draft={initialDraft} onChange={onChange} disabled={false} t={tZh} />
        </ClosureFluentProvider>,
      );

      const guidance = screen.getByTestId('mineru-macos-guidance');
      expect(guidance.textContent).toContain('Apple Vision');
      expect(guidance.textContent).toContain(tZh('researchSettings.mineruMacosNoticeTitle'));

      expect(screen.queryByTestId('mineru-macos-local-disabled-btn')).toBeNull();
      expect(screen.getByTestId('mineru-macos-switch-self-hosted-btn')).toBeEnabled();
      expect(screen.getByLabelText(tZh('researchSettings.mineruTier'))).toBeDisabled();
      expect(screen.getByLabelText(tZh('researchSettings.mineruOcrMode'))).toBeDisabled();

      fireEvent.click(screen.getByTestId('mineru-macos-switch-online-btn'));
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ mode: 'online' }));

      // On win32: macOS guidance disappears and local controls remain enabled
      activePlatform = 'win32';
      rerender(
        <ClosureFluentProvider>
          <MineruConfigSection draft={initialDraft} onChange={onChange} disabled={false} t={tZh} />
        </ClosureFluentProvider>,
      );
      expect(screen.queryByTestId('mineru-macos-guidance')).toBeNull();
      expect(screen.queryByTestId('mineru-macos-local-disabled-btn')).toBeNull();
      expect(screen.getByLabelText(tZh('researchSettings.mineruTier'))).toBeEnabled();
      expect(screen.getByLabelText(tZh('researchSettings.mineruOcrMode'))).toBeEnabled();
    });
  });

  describe('5. onExternalOpen (00000 sandbox guard + safe confirmation) & onPowerEvent (dispatch + cleanup)', () => {
    it('classifies allowed external open payloads Fail-Closed and rejects unsafe schemes', () => {
      expect(
        classifyExternalOpenPayload({
          kind: 'project-file',
          path: '/Users/dev/Downloads/anime.vpack',
          receivedAt: 1,
        }),
      ).toEqual({
        kind: 'vpack',
        filePath: '/Users/dev/Downloads/anime.vpack',
        fileName: 'anime.vpack',
      });
      expect(
        classifyExternalOpenPayload({
          kind: 'project-file',
          path: '/Users/dev/Downloads/continent.closure-map.zip',
          receivedAt: 1,
        }),
      ).toEqual({
        kind: 'atlas-archive',
        filePath: '/Users/dev/Downloads/continent.closure-map.zip',
        fileName: 'continent.closure-map.zip',
      });
      expect(
        classifyExternalOpenPayload({
          kind: 'deep-link',
          url: 'closure://settings',
          receivedAt: 1,
        }),
      ).toMatchObject({ kind: 'deep-link', action: 'settings' });
      expect(
        classifyExternalOpenPayload({
          kind: 'deep-link',
          url: 'javascript:alert(1)',
          receivedAt: 1,
        }).kind,
      ).toBe('unsupported');
      expect(
        classifyExternalOpenPayload({
          kind: 'project-file',
          path: '/Applications/Evil.app',
          receivedAt: 1,
        }).kind,
      ).toBe('unsupported');
    });

    it('blocks external opens inside 00000 showcase sandbox, requires confirmation in real projects, dispatches power events, and cleans up on unmount', async () => {
      let externalOpenCb: ((payload: ExternalOpenPayload) => void) | null = null;
      let powerEventCb: ((event: PowerMonitorEventType) => void) | null = null;
      const unsubExternal = vi.fn(() => {
        externalOpenCb = null;
      });
      const unsubPower = vi.fn(() => {
        powerEventCb = null;
      });
      const writeLog = vi.fn(async () => {});

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: {
          platform: 'darwin',
          onExternalOpen: vi.fn((cb: (payload: ExternalOpenPayload) => void) => {
            externalOpenCb = cb;
            return unsubExternal;
          }),
          onPowerEvent: vi.fn((cb: (event: PowerMonitorEventType) => void) => {
            powerEventCb = cb;
            return unsubPower;
          }),
          getWindowMaterialState: vi.fn(async () => ({
            platform: 'darwin',
            effective: 'none',
            systemReducedTransparency: false,
            options: ['none'],
          })),
          onWindowMaterialChanged: vi.fn(() => () => {}),
        },
        observability: { writeLog },
      };

      const receivedExternalEvents: unknown[] = [];
      const receivedPowerEvents: Array<{ event: PowerMonitorEventType }> = [];
      const onExtDom = (e: Event) => receivedExternalEvents.push((e as CustomEvent).detail);
      const onPwrDom = (e: Event) =>
        receivedPowerEvents.push((e as CustomEvent<{ event: PowerMonitorEventType }>).detail);
      window.addEventListener(CLOSURE_EXTERNAL_OPEN_DOM_EVENT, onExtDom);
      window.addEventListener(CLOSURE_POWER_DOM_EVENT, onPwrDom);

      try {
        // 1) In 00000 showcase sandbox -> MUST block .vpack / .closure-map.zip / closure://
        useAppStore.setState({
          resolvedLocale: 'zh-CN',
          activePage: 'overview',
          currentProject: {
            projectId: '00000',
            name: '示范书',
            path: '/sandbox/00000',
            type: 'novel',
            isSandboxShowcase: true,
          },
        } as never);

        const { unmount } = render(
          <ClosureFluentProvider>
            <div>root</div>
          </ClosureFluentProvider>,
        );

        await act(async () => {
          externalOpenCb?.({
            kind: 'project-file',
            path: '/Users/dev/style.vpack',
            receivedAt: Date.now(),
          });
          await Promise.resolve();
        });

        expect(useConfirmStore.getState().confirmOpen).toBe(false);
        expect(useAppStore.getState().activePage).toBe('overview');
        expect(receivedExternalEvents).toHaveLength(0);
        expect(useToastStore.getState().toasts.at(-1)?.message).toBe(
          tZh('desktopEvents.externalOpenSandboxBlocked'),
        );

        // 2) Switch to real project -> .vpack requires explicit user confirmation before navigating
        useToastStore.setState({ toasts: [] });
        useAppStore.setState({
          resolvedLocale: 'zh-CN',
          activePage: 'overview',
          currentProject: {
            projectId: 'proj-real',
            name: '真实作品',
            path: '/Users/dev/RealNovel',
            type: 'novel',
            isSandboxShowcase: false,
          },
        } as never);

        act(() => {
          externalOpenCb?.({
            kind: 'project-file',
            path: '/Users/dev/cyber.vpack',
            receivedAt: Date.now(),
          });
        });

        await waitFor(() => {
          expect(useConfirmStore.getState().confirmOpen).toBe(true);
        });
        expect(useConfirmStore.getState().confirmOptions?.title).toBe(
          tZh('desktopEvents.vpackConfirmTitle'),
        );
        expect(useAppStore.getState().activePage).toBe('overview');

        // Confirm -> navigates to Visual Studio (image_gen) and dispatches confirmed DOM event
        await act(async () => {
          useConfirmStore.getState().resolveConfirm(true);
          await Promise.resolve();
        });

        expect(useAppStore.getState().activePage).toBe('image_gen');
        expect(receivedExternalEvents).toHaveLength(1);
        expect(receivedExternalEvents[0]).toMatchObject({
          kind: 'vpack',
          fileName: 'cyber.vpack',
          confirmed: true,
        });

        // 3) .closure-map.zip -> confirm navigates to World Atlas (world_map)
        act(() => {
          externalOpenCb?.({
            kind: 'project-file',
            path: '/Users/dev/world.closure-map.zip',
            receivedAt: Date.now(),
          });
        });
        await waitFor(() => {
          expect(useConfirmStore.getState().confirmOpen).toBe(true);
        });
        await act(async () => {
          useConfirmStore.getState().resolveConfirm(true);
          await Promise.resolve();
        });
        expect(useAppStore.getState().activePage).toBe('world_map');

        // 4) closure://settings deep link opens Settings dialog
        expect(useAppStore.getState().settingsDialogOpen).toBe(false);
        await act(async () => {
          externalOpenCb?.({
            kind: 'deep-link',
            url: 'closure://settings',
            receivedAt: Date.now(),
          });
          await Promise.resolve();
        });
        expect(useAppStore.getState().settingsDialogOpen).toBe(true);

        // 5) Power events: suspend / lock-screen / unlock-screen / resume / shutdown
        useToastStore.setState({ toasts: [] });
        act(() => {
          powerEventCb?.('suspend');
          powerEventCb?.('lock-screen');
          powerEventCb?.('unlock-screen');
          powerEventCb?.('resume');
          powerEventCb?.('shutdown');
        });
        expect(receivedPowerEvents.map((d) => d.event)).toEqual([
          'suspend',
          'lock-screen',
          'unlock-screen',
          'resume',
          'shutdown',
        ]);
        expect(getLastPowerEventSnapshot()?.event).toBe('shutdown');
        expect(
          useToastStore
            .getState()
            .toasts.some((toast) => toast.message === tZh('desktopEvents.powerResumedNotice')),
        ).toBe(true);

        // 6) Unmount calls both unsubscribe callbacks cleanly (zero memory leak)
        unmount();
        expect(unsubExternal).toHaveBeenCalledTimes(1);
        expect(unsubPower).toHaveBeenCalledTimes(1);
        expect(externalOpenCb).toBeNull();
        expect(powerEventCb).toBeNull();
      } finally {
        window.removeEventListener(CLOSURE_EXTERNAL_OPEN_DOM_EVENT, onExtDom);
        window.removeEventListener(CLOSURE_POWER_DOM_EVENT, onPwrDom);
      }
    });

    it('serializes rapid real-project onExternalOpen events so confirm dialogs never overwrite each other and stops queued items on unmount', async () => {
      let externalOpenCb: ((payload: ExternalOpenPayload) => void) | null = null;

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: {
          platform: 'darwin',
          onExternalOpen: vi.fn((cb: (payload: ExternalOpenPayload) => void) => {
            externalOpenCb = cb;
            return () => {
              externalOpenCb = null;
            };
          }),
          onPowerEvent: vi.fn(() => () => {}),
          getWindowMaterialState: vi.fn(async () => ({
            platform: 'darwin',
            effective: 'none',
            systemReducedTransparency: false,
            options: ['none'],
          })),
          onWindowMaterialChanged: vi.fn(() => () => {}),
        },
        observability: { writeLog: vi.fn(async () => {}) },
      };

      const receivedExternalEvents: Array<{ kind: string; fileName: string }> = [];
      const onExtDom = (e: Event) =>
        receivedExternalEvents.push((e as CustomEvent<{ kind: string; fileName: string }>).detail);
      window.addEventListener(CLOSURE_EXTERNAL_OPEN_DOM_EVENT, onExtDom);

      try {
        useAppStore.setState({
          resolvedLocale: 'zh-CN',
          activePage: 'overview',
          currentProject: {
            projectId: 'proj-serial',
            name: '连续打开测试作品',
            path: '/Users/dev/SerialNovel',
            type: 'novel',
            isSandboxShowcase: false,
          },
        } as never);

        const { unmount } = render(
          <ClosureFluentProvider>
            <div>root</div>
          </ClosureFluentProvider>,
        );

        // Rapidly trigger two real-project open-file events back-to-back
        act(() => {
          externalOpenCb?.({
            kind: 'project-file',
            path: '/Users/dev/first.vpack',
            receivedAt: Date.now(),
          });
          externalOpenCb?.({
            kind: 'project-file',
            path: '/Users/dev/second.closure-map.zip',
            receivedAt: Date.now() + 1,
          });
        });

        // Dialog 1 must remain intact and NOT be overwritten by Dialog 2
        await waitFor(() => {
          expect(useConfirmStore.getState().confirmOpen).toBe(true);
        });
        expect(useConfirmStore.getState().confirmOptions?.title).toBe(
          tZh('desktopEvents.vpackConfirmTitle'),
        );
        expect(useConfirmStore.getState().confirmOptions?.message).toContain('first.vpack');
        expect(receivedExternalEvents).toHaveLength(0);

        // Cancel Dialog 1 -> Dialog 2 must then appear cleanly without being lost
        await act(async () => {
          useConfirmStore.getState().resolveConfirm(false);
          await Promise.resolve();
        });

        await waitFor(() => {
          expect(useConfirmStore.getState().confirmOpen).toBe(true);
          expect(useConfirmStore.getState().confirmOptions?.title).toBe(
            tZh('desktopEvents.atlasArchiveConfirmTitle'),
          );
        });
        expect(useConfirmStore.getState().confirmOptions?.message).toContain(
          'second.closure-map.zip',
        );
        expect(receivedExternalEvents).toHaveLength(0);

        // Confirm Dialog 2 -> navigates to world_map and dispatches only the confirmed 2nd event
        await act(async () => {
          useConfirmStore.getState().resolveConfirm(true);
          await Promise.resolve();
        });

        await waitFor(() => {
          expect(useAppStore.getState().activePage).toBe('world_map');
          expect(receivedExternalEvents).toHaveLength(1);
        });
        expect(receivedExternalEvents[0]).toMatchObject({
          kind: 'atlas-archive',
          fileName: 'second.closure-map.zip',
        });

        // Verify unmount halts any queued 2nd event when Dialog 1 is active
        act(() => {
          externalOpenCb?.({
            kind: 'project-file',
            path: '/Users/dev/third.vpack',
            receivedAt: Date.now() + 2,
          });
          externalOpenCb?.({
            kind: 'project-file',
            path: '/Users/dev/fourth.vpack',
            receivedAt: Date.now() + 3,
          });
        });
        await waitFor(() => {
          expect(useConfirmStore.getState().confirmOpen).toBe(true);
          expect(useConfirmStore.getState().confirmOptions?.message).toContain('third.vpack');
        });

        unmount();
        await act(async () => {
          useConfirmStore.getState().resolveConfirm(true);
          await Promise.resolve();
          await Promise.resolve();
        });

        // Neither the resolved-after-unmount 3rd event nor the queued 4th event may open or dispatch
        expect(useConfirmStore.getState().confirmOpen).toBe(false);
        expect(receivedExternalEvents).toHaveLength(1);
      } finally {
        window.removeEventListener(CLOSURE_EXTERNAL_OPEN_DOM_EVENT, onExtDom);
      }
    });
  });
});
