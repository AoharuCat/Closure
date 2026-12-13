/**
 * Closure Linux Phase 2 visible UI fixes behavior tests:
 * 1. UpdateAvailableDialog manual download routes to `system.openExternal` (not `openPath`).
 * 2. `fonts.ts` 3-baseline Fontconfig probe rejects missing Windows fonts & ships Linux CJK presets.
 * 3. Wayland unfocused `navigator.clipboard.writeText` rejection is caught safely without false
 *    "copied" success feedback across TimelineFileDiffDrawer, WorldSystemTablesView,
 *    CraftPackDetail, CraftSkillDetail, and AssetsPanel.
 * 4. `studioMediaUrl` normalizes POSIX & Windows paths into canonical 3-slash `closure-file:///` URLs.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CustomWorldTableDef,
  CustomWorldTableDetail,
  CustomWorldTableSummary,
  GitFileAtCommitDetail,
  PresetHubPackRecord,
} from '@closure/shared-contracts';
import { UpdateAvailableDialog } from '../src/shared/components/UpdateAvailableDialog';
import { CHINESE_FONT_PRESETS, isFontInstalled } from '../src/shared/components/settings/fonts';
import { AssetsPanel } from '../src/features/assets/AssetsPanel';
import { CraftPackDetail } from '../src/features/craft/CraftPackDetail';
import { CraftSkillDetail } from '../src/features/craft/CraftSkillDetail';
import { studioMediaUrl } from '../src/features/editor/visualAssets/studio/studioMediaUrl';
import { TimelineFileDiffDrawer } from '../src/features/timeline/TimelineFileDiffDrawer';
import { WorldSystemTablesView } from '../src/features/world-state/WorldSystemTablesView';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';

const ORIGINAL_CLIPBOARD_DESC = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const INITIAL_APP_STATE = useAppStore.getState();

function stubMatchMedia(): void {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    media: '',
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
}

function setClipboardWriteText(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

function restoreClipboard(): void {
  if (ORIGINAL_CLIPBOARD_DESC) {
    Object.defineProperty(navigator, 'clipboard', ORIGINAL_CLIPBOARD_DESC);
  } else {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Closure Linux Phase 2 UI fixes', () => {
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    unhandledRejections.length = 0;
    process.on('unhandledRejection', onUnhandledRejection);
    document.documentElement.dataset.motion = 'reduced';
    stubMatchMedia();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      animationEffects: false,
      updateDialogOpen: false,
      updateLastResult: null,
      updatePhase: 'idle',
      downloadPercent: 0,
      dismissUpdateDialog: INITIAL_APP_STATE.dismissUpdateDialog,
      loadWorldCustomTables: INITIAL_APP_STATE.loadWorldCustomTables,
      loadWorldCustomTableDetail: INITIAL_APP_STATE.loadWorldCustomTableDetail,
    });
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandledRejection);
    cleanup();
    restoreClipboard();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      currentProject: INITIAL_APP_STATE.currentProject,
      updateDialogOpen: false,
      updateLastResult: null,
      updatePhase: 'idle',
      downloadPercent: 0,
      dismissUpdateDialog: INITIAL_APP_STATE.dismissUpdateDialog,
      loadWorldCustomTables: INITIAL_APP_STATE.loadWorldCustomTables,
      loadWorldCustomTableDetail: INITIAL_APP_STATE.loadWorldCustomTableDetail,
      worldCustomTables: [],
      selectedCustomTableId: null,
      worldCustomTableDetail: null,
      worldCustomTableDetailTableId: null,
      worldCustomTableAsOfT: null,
      worldCustomTableDetailAsOfT: null,
    });
    delete document.documentElement.dataset.motion;
    expect(unhandledRejections).toEqual([]);
  });

  describe('1. UpdateAvailableDialog manual download (Linux .deb / unpackaged)', () => {
    const releaseUrl = 'https://github.com/closure-app/closure/releases/tag/v0.5.1';

    it('calls system.openExternal(url) instead of system.openPath on manual download click', async () => {
      const openExternal = vi.fn();
      const openPath = vi.fn();
      const dismissUpdateDialog = vi.fn();
      vi.stubGlobal('closureDesktop', {
        system: { openExternal, openPath },
      });
      useAppStore.setState({
        updateDialogOpen: true,
        updatePhase: 'idle',
        resolvedLocale: 'zh-CN',
        dismissUpdateDialog,
        updateLastResult: {
          status: 'available',
          currentVersion: '0.5.0',
          latestVersion: '0.5.1',
          isMajor: false,
          manual: true,
          downloadUrl: releaseUrl,
        },
      });

      render(
        <ClosureFluentProvider>
          <UpdateAvailableDialog />
        </ClosureFluentProvider>,
      );

      const downloadBtn = await screen.findByRole('button', {
        name: translate('zh-CN', 'update.download'),
      });
      fireEvent.click(downloadBtn);
      await flushMicrotasks();

      expect(openExternal).toHaveBeenCalledTimes(1);
      expect(openExternal).toHaveBeenCalledWith(releaseUrl);
      expect(openPath).not.toHaveBeenCalled();
      expect(dismissUpdateDialog).toHaveBeenCalledTimes(1);
    });

    it('catches async rejection from openExternal and falls back to window.open when bridge is absent', async () => {
      const openExternal = vi.fn(() => Promise.reject(new Error('xdg-open failed')));
      vi.stubGlobal('closureDesktop', { system: { openExternal } });
      useAppStore.setState({
        updateDialogOpen: true,
        updatePhase: 'idle',
        resolvedLocale: 'zh-CN',
        dismissUpdateDialog: vi.fn(),
        updateLastResult: {
          status: 'available',
          currentVersion: '0.5.0',
          latestVersion: '0.5.1',
          isMajor: false,
          manual: true,
          downloadUrl: releaseUrl,
        },
      });

      const first = render(
        <ClosureFluentProvider>
          <UpdateAvailableDialog />
        </ClosureFluentProvider>,
      );
      fireEvent.click(
        await screen.findByRole('button', { name: translate('zh-CN', 'update.download') }),
      );
      await flushMicrotasks();
      expect(openExternal).toHaveBeenCalledWith(releaseUrl);
      first.unmount();

      const windowOpen = vi.spyOn(window, 'open').mockReturnValue(null);
      vi.stubGlobal('closureDesktop', { system: {} });
      render(
        <ClosureFluentProvider>
          <UpdateAvailableDialog />
        </ClosureFluentProvider>,
      );
      fireEvent.click(
        await screen.findByRole('button', { name: translate('zh-CN', 'update.download') }),
      );
      expect(windowOpen).toHaveBeenCalledWith(releaseUrl, '_blank', 'noopener,noreferrer');
    });
  });

  describe('2. fonts.ts Linux Fontconfig 3-baseline detection & Linux presets', () => {
    it('includes the 5 common Linux CJK presets without duplicate family entries', () => {
      const families = CHINESE_FONT_PRESETS.map((p) => p.family);
      expect(new Set(families).size).toBe(families.length);
      for (const expected of [
        'Noto Sans SC',
        'Noto Serif SC',
        'LXGW WenKai',
        'Sarasa Gothic SC',
        'AR PL UMing CN',
      ]) {
        expect(families).toContain(expected);
      }
    });

    it('returns false under Linux Fontconfig fallback where unknown Windows fonts match all 3 generic baselines', () => {
      const seenFonts: string[] = [];
      const mockCtx = {
        font: '',
        measureText: vi.fn(() => {
          seenFonts.push(mockCtx.font);
          // Simulate Linux Fontconfig where all 3 generic families collapse to identical width
          // for unknown Windows fonts (exact bug that previously caused 100% false positives).
          return { width: 200 } as TextMetrics;
        }),
      };
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
        mockCtx as unknown as CanvasRenderingContext2D,
      );

      expect(isFontInstalled('Microsoft YaHei')).toBe(false);
      expect(isFontInstalled('SimSun')).toBe(false);
      expect(isFontInstalled('KaiTi')).toBe(false);

      // Generic baselines are cached for the same measureText function (measured once each).
      expect(seenFonts.filter((f) => f === '40px monospace')).toHaveLength(1);
      expect(seenFonts.filter((f) => f === '40px sans-serif')).toHaveLength(1);
      expect(seenFonts.filter((f) => f === '40px serif')).toHaveLength(1);
    });

    it('returns true when an installed font diverges >= 0.5px from at least one generic baseline', () => {
      const mockCtx = {
        font: '',
        measureText: vi.fn(() => {
          const f = mockCtx.font;
          if (f === '40px monospace') return { width: 320 } as TextMetrics;
          if (f === '40px sans-serif') return { width: 260 } as TextMetrics;
          if (f === '40px serif') return { width: 275 } as TextMetrics;
          // Installed font matches sans-serif identically (e.g. default system sans)
          // yet clearly diverges from monospace baseline.
          if (f === '40px "Noto Sans SC", monospace') return { width: 260 } as TextMetrics;
          if (f === '40px "Noto Sans SC", sans-serif') return { width: 260 } as TextMetrics;
          if (f === '40px "Noto Sans SC", serif') return { width: 260 } as TextMetrics;
          // Sub-threshold jitter (< 0.5px) must still report false.
          if (f === '40px "JitterFont", monospace') return { width: 320.49 } as TextMetrics;
          if (f === '40px "JitterFont", sans-serif') return { width: 260.4 } as TextMetrics;
          if (f === '40px "JitterFont", serif') return { width: 275.2 } as TextMetrics;
          // Exact 0.5px boundary on serif reports true.
          if (f === '40px "EdgeSerif", serif') return { width: 275.5 } as TextMetrics;
          // Unknown fonts fall back to each generic baseline.
          if (f.endsWith(', monospace')) return { width: 320 } as TextMetrics;
          if (f.endsWith(', sans-serif')) return { width: 260 } as TextMetrics;
          return { width: 275 } as TextMetrics;
        }),
      };
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
        mockCtx as unknown as CanvasRenderingContext2D,
      );

      expect(isFontInstalled('Noto Sans SC')).toBe(true);
      expect(isFontInstalled('EdgeSerif')).toBe(true);
      expect(isFontInstalled('JitterFont')).toBe(false);
      expect(isFontInstalled('Microsoft YaHei')).toBe(false);
      expect(isFontInstalled('   ')).toBe(false);
      expect(isFontInstalled('Bad\nFont')).toBe(false);
    });

    it('escapes quotes safely and keeps true fallback when canvas 2d context is unavailable', () => {
      const assignedFonts: string[] = [];
      const mockCtx = {
        _font: '',
        get font() {
          return this._font;
        },
        set font(val: string) {
          this._font = val;
          assignedFonts.push(val);
        },
        measureText: vi.fn(() => ({ width: 210 }) as TextMetrics),
      };
      const ctxSpy = vi
        .spyOn(HTMLCanvasElement.prototype, 'getContext')
        .mockReturnValue(mockCtx as unknown as CanvasRenderingContext2D);

      expect(isFontInstalled('O\'Reilly "Quote"')).toBe(false);
      expect(assignedFonts.some((f) => f.includes('\\"Quote\\"') && f.includes("\\'Reilly"))).toBe(
        true,
      );

      ctxSpy.mockReturnValue(null);
      expect(isFontInstalled('SimSun')).toBe(true);
    });
  });

  describe('3. Wayland unfocused clipboard.writeText rejection guards', () => {
    const waylandError = () => new DOMException('Document is not focused.', 'NotAllowedError');

    it('TimelineFileDiffDrawer catches rejection, logs warn, omits success toast, and toasts on success', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const writeText = vi.fn().mockRejectedValue(waylandError());
      setClipboardWriteText(writeText);

      const detail: GitFileAtCommitDetail = {
        filepath: 'chapters/ch01.md',
        oid: '1234567890abcdef',
        parentOid: '0000000000111111',
        status: 'modified',
        content: 'updated prose',
        parentContent: 'previous prose',
        unifiedDiff: '--- a/ch01.md\n+++ b/ch01.md\n@@ -1 +1 @@\n-previous prose\n+updated prose',
        truncated: false,
      };

      render(
        <ClosureFluentProvider>
          <TimelineFileDiffDrawer
            open
            projectDir="/tmp/closure-proj"
            oid={detail.oid}
            filepath={detail.filepath}
            loadFileDetail={vi.fn(async () => detail)}
            onClose={vi.fn()}
            t={(k) => k}
          />
        </ClosureFluentProvider>,
      );

      const copyDiffBtn = await screen.findByTestId('timeline-drawer-copy-diff');
      const copyContentBtn = screen.getByTestId('timeline-drawer-copy-content');

      fireEvent.click(copyDiffBtn);
      fireEvent.click(copyContentBtn);
      await flushMicrotasks();

      expect(writeText).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(
        useToastStore.getState().toasts.filter((item) => item.level === 'success'),
      ).toHaveLength(0);

      writeText.mockResolvedValueOnce(undefined);
      fireEvent.click(copyDiffBtn);
      await waitFor(() => {
        expect(useToastStore.getState().toasts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ level: 'success', message: 'timeline.fileDrawerCopiedDiff' }),
          ]),
        );
      });
    });

    it('WorldSystemTablesView catches rejection, logs warn, omits success toast, and toasts on success', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const writeText = vi.fn().mockRejectedValue(waylandError());
      setClipboardWriteText(writeText);

      const def: CustomWorldTableDef = {
        tableId: 'hero_status',
        schemaVersion: 1,
        name: 'Hero Status',
        category: 'system_panel',
        mode: 'singleton_kv',
        primaryKeyColumn: 'id',
        promptTier: 'core',
        columns: [{ key: 'hp', label: 'HP', type: 'number', min: 0, overflowCarry: true }],
        invariants: [],
      };
      const summary: CustomWorldTableSummary = {
        tableId: def.tableId,
        def,
        rowCount: 1,
        updatedAt: '2026-11-28T00:00:00Z',
      };
      const detail: CustomWorldTableDetail = {
        projectId: 'p-linux',
        tableId: def.tableId,
        updatedAt: '2026-11-28T00:00:00Z',
        def,
        rows: [{ rowKey: 'main', values: { hp: 100 } }],
        recentDeltas: [],
      };

      // Set `currentProject` first so `projectSubscription`'s synchronous
      // `runProjectResets()` runs before seeding the world custom table state.
      useAppStore.setState({
        currentProject: {
          projectId: 'p-linux',
          name: 'Linux Book',
          path: '/tmp/linux-book',
          type: 'novel',
        },
      });
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        worldCustomTables: [summary],
        selectedCustomTableId: def.tableId,
        worldCustomTableDetail: detail,
        worldCustomTableDetailTableId: def.tableId,
        worldCustomTableAsOfT: null,
        worldCustomTableDetailAsOfT: null,
        worldCustomTablesLoading: false,
        worldCustomTablesError: null,
        worldCustomTableDetailLoading: false,
        worldCustomTableDetailError: null,
        worldCustomTableMutating: false,
        worldCustomTableDryRunResult: null,
        loadWorldCustomTables: vi.fn(async () => {}),
        loadWorldCustomTableDetail: vi.fn(async () => {}),
      });

      render(
        <ClosureFluentProvider>
          <WorldSystemTablesView t={(k) => k} panelId="sys-panel" labelledBy="sys-tab" />
        </ClosureFluentProvider>,
      );

      const fullHudPane = await screen.findByTestId('world-hud-preview-full');
      const copyBtn = within(fullHudPane).getByRole('button');

      fireEvent.click(copyBtn);
      await flushMicrotasks();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(
        useToastStore.getState().toasts.filter((item) => item.level === 'success'),
      ).toHaveLength(0);

      writeText.mockResolvedValueOnce(undefined);
      fireEvent.click(copyBtn);
      await waitFor(() => {
        expect(useToastStore.getState().toasts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              level: 'success',
              message: 'worldState.systemTables.editor.hudCopied',
            }),
          ]),
        );
      });
    });

    it('CraftPackDetail catches rejection, logs warn, omits success toast, and shows copyFailed error toast', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const writeText = vi.fn().mockRejectedValue(waylandError());
      setClipboardWriteText(writeText);

      const pack: PresetHubPackRecord = {
        packId: 'pack-linux-1',
        kind: 'writing_rules',
        name: 'Wayland Test Pack',
        genreTags: ['sci-fi'],
        ratingScope: 'general',
        schemaVersion: 1,
        payload: { rule: 'no-crash' },
        createdAt: '2026-11-28T00:00:00Z',
        updatedAt: '2026-11-28T00:00:00Z',
      };

      const { container } = render(
        <ClosureFluentProvider>
          <CraftPackDetail pack={pack} onDeleted={vi.fn()} />
        </ClosureFluentProvider>,
      );

      const copyBtn = container.querySelector(
        '[data-craft-pack-action="copy"]',
      ) as HTMLButtonElement;
      expect(copyBtn).not.toBeNull();
      fireEvent.click(copyBtn);
      await flushMicrotasks();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(
        useToastStore.getState().toasts.filter((item) => item.level === 'success'),
      ).toHaveLength(0);
      expect(useToastStore.getState().toasts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'error',
            message: translate('zh-CN', 'craft.hub.packs.copyFailedToast'),
          }),
        ]),
      );
    });

    it('CraftSkillDetail catches rejection, logs warn, omits success toast, and shows copyFailed error toast', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const writeText = vi.fn().mockRejectedValue(waylandError());
      setClipboardWriteText(writeText);

      vi.stubGlobal('closureDesktop', {
        craft: {
          readSkill: vi.fn(async () => ({
            found: true,
            skill: {
              skillId: 'skill-linux-1',
              name: 'Wayland Skill',
              description: 'Clipboard resilience test',
              appliesTo: [],
              referenceFiles: [],
              relativePath: 'skill-linux-1/SKILL.md',
            },
            markdown: '---\ntitle: Wayland Skill\n---\n# Body Content',
          })),
        },
      });

      const { container } = render(
        <ClosureFluentProvider>
          <CraftSkillDetail skillId="skill-linux-1" />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-craft-skill-action="copy"]')).not.toBeNull();
      });

      const copyBtn = container.querySelector(
        '[data-craft-skill-action="copy"]',
      ) as HTMLButtonElement;
      fireEvent.click(copyBtn);
      await flushMicrotasks();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(
        useToastStore.getState().toasts.filter((item) => item.level === 'success'),
      ).toHaveLength(0);
      expect(useToastStore.getState().toasts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'error',
            message: translate('zh-CN', 'craft.hub.skills.copyFailedToast'),
          }),
        ]),
      );
    });

    it('AssetsPanel handleCopySha catches clipboard rejection / missing API without false success toast, and toasts on resolve', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const writeText = vi.fn().mockRejectedValue(waylandError());
      setClipboardWriteText(writeText);
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );

      const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
      const regAsset = {
        assetId: 'va-linux-sha-1',
        projectId: 'p-linux-assets',
        relativePath: 'assets/images/hero-linux.png',
        sha256: sha,
        mimeType: 'image/png',
        byteLength: 1024,
        width: 512,
        height: 512,
        originKind: 'imported' as const,
        parentAssetId: null,
        derivationKind: 'root' as const,
        recipeId: null,
        stylePackId: null,
        promptFingerprint: null,
        rail: 'general' as const,
        blurOverride: 'auto' as const,
        metadataSource: 'none' as const,
        seed: null,
        deletedAt: null,
        createdAt: '2026-11-28T00:00:00Z',
        updatedAt: '2026-11-28T00:00:00Z',
      };

      vi.stubGlobal('closureDesktop', {
        visualStudio: {
          assetsList: vi.fn(async () => ({ assets: [regAsset] })),
          assetDetail: vi.fn(async () => ({
            asset: regAsset,
            backlinks: [],
            derivationTree: {
              rootAssetId: regAsset.assetId,
              targetAssetId: regAsset.assetId,
              ancestors: [],
              descendants: [],
              edges: [],
            },
          })),
          onAssetsChanged: vi.fn(() => () => {}),
        },
      });

      const prevRefreshAtlas = useAppStore.getState().refreshAtlasSnapshot;
      useAppStore.setState({
        currentProject: {
          projectId: 'p-linux-assets',
          name: 'Linux Assets Book',
          path: '/home/alice/book',
          type: 'novel',
        },
      });
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        refreshAtlasSnapshot: vi.fn(async () => null),
      });

      try {
        render(
          <ClosureFluentProvider>
            <AssetsPanel />
          </ClosureFluentProvider>,
        );

        const thumb = await screen.findByAltText('hero-linux');
        fireEvent.click(thumb);

        const copyShaBtn = await screen.findByRole('button', {
          name: translate('zh-CN', 'assets.dedupCopySha'),
        });

        // 1. Wayland unfocused clipboard rejection -> warn logged, no false success toast.
        fireEvent.click(copyShaBtn);
        await flushMicrotasks();

        expect(writeText).toHaveBeenCalledTimes(1);
        expect(writeText).toHaveBeenCalledWith(sha);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(
          useToastStore.getState().toasts.filter((item) => item.level === 'success'),
        ).toHaveLength(0);

        // 2. Missing navigator.clipboard API -> warn logged, no false success toast.
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: undefined,
        });
        fireEvent.click(copyShaBtn);
        await flushMicrotasks();

        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(
          useToastStore.getState().toasts.filter((item) => item.level === 'success'),
        ).toHaveLength(0);

        // 3. Successful clipboard write -> emits dedupShaCopied success toast.
        writeText.mockResolvedValueOnce(undefined);
        setClipboardWriteText(writeText);
        fireEvent.click(copyShaBtn);
        await waitFor(() => {
          expect(useToastStore.getState().toasts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                level: 'success',
                message: translate('zh-CN', 'assets.dedupShaCopied'),
              }),
            ]),
          );
        });
        expect(writeText).toHaveBeenCalledTimes(2);
      } finally {
        useAppStore.setState({ refreshAtlasSnapshot: prevRefreshAtlas });
      }
    });
  });

  describe('4. studioMediaUrl 3-slash POSIX & Windows URL normalization', () => {
    const STRICT_THREE_SLASH_RE = /^closure-file:\/\/\/(?!\/)/;

    it('emits canonical 3-slash URLs for Linux POSIX project paths (never 4-slash)', () => {
      const normal = studioMediaUrl('/home/alice/book', 'img/a.png');
      const trailingSlash = studioMediaUrl('/home/alice/book/', 'img/a.png');
      const multiSlash = studioMediaUrl('///home/alice/book///', 'img/a.png');
      const fsRoot = studioMediaUrl('/', 'img/a.png');

      expect(normal).toBe('closure-file:///home/alice/book/img/a.png');
      expect(trailingSlash).toBe('closure-file:///home/alice/book/img/a.png');
      expect(multiSlash).toBe('closure-file:///home/alice/book/img/a.png');
      expect(fsRoot).toBe('closure-file:///img/a.png');

      for (const url of [normal, trailingSlash, multiSlash, fsRoot]) {
        expect(url).toMatch(STRICT_THREE_SLASH_RE);
      }
    });

    it('strips leading slashes/backslashes from relative paths while encoding special segments', () => {
      expect(studioMediaUrl('/home/alice/book', '/img/a.png')).toBe(
        'closure-file:///home/alice/book/img/a.png',
      );
      expect(studioMediaUrl('/home/alice/book/', '///assets/images/hero 100%#1.png')).toBe(
        'closure-file:///home/alice/book/assets/images/hero%20100%25%231.png',
      );
      expect(studioMediaUrl('/home/alice/book', '\\img\\scene #2.png')).toBe(
        'closure-file:///home/alice/book/img/scene%20%232.png',
      );
    });

    it('preserves Windows drive letters unencoded with canonical 3-slash prefix', () => {
      expect(studioMediaUrl('C:\\proj', 'img/a.png')).toBe('closure-file:///C:/proj/img/a.png');
      expect(studioMediaUrl('C:\\proj\\book\\', '\\assets\\images\\scene 50%#a.png')).toBe(
        'closure-file:///C:/proj/book/assets/images/scene%2050%25%23a.png',
      );
      expect(studioMediaUrl('C:/proj', '/img/a.png')).toBe('closure-file:///C:/proj/img/a.png');
      expect(studioMediaUrl('C:\\', 'img/a.png')).toBe('closure-file:///C:/img/a.png');
    });
  });
});
