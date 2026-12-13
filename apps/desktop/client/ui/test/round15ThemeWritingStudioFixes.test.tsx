// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import {
  CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD,
  createDefaultWritingRulesConfig,
  resolveCustomThemeEffectiveMode,
  type AssetRecord,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import type { ImageStudioView } from '@closure/shared-contracts/contracts/image-studio';

vi.mock('../src/shared/api/assets', () => ({
  readAssetsDirectory: (...args: unknown[]) =>
    (window as any).closureDesktop?.fs?.readDirectory?.(...args) ?? Promise.resolve([]),
  listAssets: (...args: unknown[]) =>
    (window as any).closureDesktop?.assets?.listAssets?.(...args) ?? Promise.resolve([]),
  upsertAsset: (...args: unknown[]) =>
    (window as any).closureDesktop?.assets?.upsertAsset?.(...args) ?? Promise.resolve(undefined),
  updateAsset: (...args: unknown[]) =>
    (window as any).closureDesktop?.assets?.updateAsset?.(...args) ?? Promise.resolve(undefined),
  deleteAsset: (...args: unknown[]) =>
    (window as any).closureDesktop?.assets?.deleteAsset?.(...args) ?? Promise.resolve(undefined),
  deleteEntry: (...args: unknown[]) =>
    (window as any).closureDesktop?.fs?.deleteEntry?.(...args) ?? Promise.resolve(undefined),
  pathExists: (...args: unknown[]) =>
    (window as any).closureDesktop?.fs?.pathExists?.(...args) ?? Promise.resolve(false),
  saveBase64Image: (...args: unknown[]) =>
    (window as any).closureDesktop?.fs?.saveBase64Image?.(...args) ?? Promise.resolve({}),
  showItemInFolder: (...args: unknown[]) =>
    (window as any).closureDesktop?.system?.showItemInFolder?.(...args),
  importAssets: (...args: unknown[]) =>
    (window as any).closureDesktop?.assets?.importAssets?.(...args) ?? Promise.resolve([]),
}));

import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  _resetCustomThemeCacheForTest,
  deriveCustomThemeTokens,
  resetCustomThemeSeed,
  setCustomThemeSeed,
} from '../src/shared/themes/customThemeEngine';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import { clearCachedWritingRules } from '../src/features/writing-rules/writingRulesApi';
import { StudioOperationPanel } from '../src/features/editor/visualAssets/studio/StudioOperationPanel';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

describe('Round 15 · Micro P1-3 custom 3-color theme polarity unification & 0.25 threshold', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetCustomThemeCacheForTest();
    delete document.documentElement.dataset.customTheme;
    delete document.documentElement.dataset.theme;
    document.documentElement.style.cssText = '';
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  afterEach(() => {
    cleanup();
    _resetCustomThemeCacheForTest();
    delete document.documentElement.dataset.customTheme;
    delete document.documentElement.dataset.theme;
    document.documentElement.style.cssText = '';
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    vi.unstubAllGlobals();
  });

  it('syncs data-theme, data-resolved-theme, color-scheme, and --acrylic-tint when switching light->Midnight and dark->Parchment/Matcha, and cleans up on disable', () => {
    useAppStore.setState({
      theme: 'light',
      themePalette: 'sakura',
      resolvedLocale: 'zh-CN',
    } as never);
    render(
      <ClosureFluentProvider>
        <div data-testid="theme-probe">probe</div>
      </ClosureFluentProvider>,
    );
    const root = document.documentElement;
    const fluentRoot = screen.getByTestId('theme-probe').closest('[data-resolved-theme]')!;

    // Baseline: preset light theme
    expect(root.dataset.theme).toBe('light');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'light');
    expect(root.style.getPropertyValue('--acrylic-tint')).toBe('');
    expect(root.style.getPropertyValue('color-scheme')).toBe('');

    // Light preset + Midnight dark custom theme (#161822)
    act(() => {
      setCustomThemeSeed(
        { enabled: true, accent: '#7aa2f7', surface: '#161822', ink: '#e2e6f3' },
        { persist: false },
      );
    });
    expect(root.dataset.customTheme).toBe('on');
    expect(root.dataset.theme).toBe('dark');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'dark');
    expect(root.style.getPropertyValue('color-scheme')).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
    expect(root.style.getPropertyValue('--acrylic-tint')).toBe('rgba(22, 24, 34, 0.85)');

    // Disable custom theme -> cleanly restores preset light & removes overrides
    act(() => {
      resetCustomThemeSeed({ persist: false });
    });
    expect(root.dataset.customTheme).toBeUndefined();
    expect(root.dataset.theme).toBe('light');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'light');
    expect(root.style.getPropertyValue('--acrylic-tint')).toBe('');
    expect(root.style.getPropertyValue('color-scheme')).toBe('');
    expect(root.style.colorScheme).toBe('');

    // Switch preset to dark, then apply Parchment (#f8f4ec) and Matcha (#f3f7f2) light custom themes
    act(() => {
      useAppStore.setState({ theme: 'dark' } as never);
    });
    expect(root.dataset.theme).toBe('dark');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'dark');

    act(() => {
      setCustomThemeSeed(
        { enabled: true, accent: '#6b5b3e', surface: '#f8f4ec', ink: '#231f1a' },
        { persist: false },
      );
    });
    expect(root.dataset.theme).toBe('light');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'light');
    expect(root.style.getPropertyValue('color-scheme')).toBe('light');
    expect(root.style.getPropertyValue('--acrylic-tint')).toBe('rgba(248, 244, 236, 0.8)');

    act(() => {
      setCustomThemeSeed(
        { enabled: true, accent: '#4e7a5b', surface: '#f3f7f2', ink: '#1c261f' },
        { persist: false },
      );
    });
    expect(root.dataset.theme).toBe('light');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'light');
    expect(root.style.getPropertyValue('--acrylic-tint')).toBe('rgba(243, 247, 242, 0.8)');

    // Turning off custom theme restores preset dark
    act(() => {
      setCustomThemeSeed({ enabled: false }, { persist: false });
    });
    expect(root.dataset.customTheme).toBeUndefined();
    expect(root.dataset.theme).toBe('dark');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'dark');
    expect(root.style.getPropertyValue('--acrylic-tint')).toBe('');
    expect(root.style.getPropertyValue('color-scheme')).toBe('');
  });

  it('aligns mid-tone surface polarity around the shared 0.25 luminance threshold', () => {
    expect(CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD).toBe(0.25);
    expect(resolveCustomThemeEffectiveMode('#999999')).toBe('light');
    expect(resolveCustomThemeEffectiveMode('#808080')).toBe('dark');

    useAppStore.setState({
      theme: 'dark',
      themePalette: 'serene',
      resolvedLocale: 'zh-CN',
    } as never);
    render(
      <ClosureFluentProvider>
        <div data-testid="midtone-probe">midtone</div>
      </ClosureFluentProvider>,
    );
    const fluentRoot = screen.getByTestId('midtone-probe').closest('[data-resolved-theme]')!;

    act(() => {
      setCustomThemeSeed(
        { enabled: true, accent: '#2b5f75', surface: '#999999', ink: '#111111' },
        { persist: false },
      );
    });
    expect(
      deriveCustomThemeTokens({
        enabled: true,
        accent: '#2b5f75',
        surface: '#999999',
        ink: '#111111',
      }).mode,
    ).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'light');
    expect(document.documentElement.style.getPropertyValue('color-scheme')).toBe('light');

    act(() => {
      setCustomThemeSeed(
        { enabled: true, accent: '#7aa2f7', surface: '#808080', ink: '#ffffff' },
        { persist: false },
      );
    });
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(fluentRoot).toHaveAttribute('data-resolved-theme', 'dark');
    expect(document.documentElement.style.getPropertyValue('color-scheme')).toBe('dark');
  });
});

describe('Round 15 · Micro P1-1 WritingRulesPage cross-project switch race & 00000 flush', () => {
  beforeEach(() => {
    clearCachedWritingRules();
    useToastStore.setState({ toasts: [] });
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      animationEffects: false,
      currentProject: null,
      novelChapters: [],
      creativeFields: {},
      projectWritingRulesByPath: {},
    } as never);
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    vi.unstubAllGlobals();
  });

  it('flushes unsaved Project A edits when switching directly into 00000 showcase sandbox', async () => {
    const pathA = 'C:/Books/ProjectA';
    const pathSandbox = 'C:/Books/00000';
    const rulesA = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    const rulesSandbox = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });

    const saveWritingRules = vi.fn(async (_projectPath: string, next: WritingRulesConfig) => next);
    const loadWritingRules = vi.fn(async (p: string) => (p === pathA ? rulesA : rulesSandbox));

    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: {
        loadWritingRules,
        saveWritingRules,
        listWritingPresets: vi.fn(async () => []),
      },
      fs: { readFile: vi.fn(async () => null) },
    };

    useAppStore.setState({
      currentProject: { projectId: 'proj-a', name: 'Project A', path: pathA, type: 'novel' },
    } as never);

    render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(loadWritingRules).toHaveBeenCalledWith(pathA));

    // Edit Project A (non-crossing profile switch starts 300ms debounce, unsaved yet)
    fireEvent.change(screen.getByTestId('book-distribution-select'), {
      target: { value: 'dual_track_hybrid' },
    });
    expect(saveWritingRules).not.toHaveBeenCalled();

    // Immediately switch into 00000 sandbox BEFORE debounce fires
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: '00000',
          name: '00000',
          path: pathSandbox,
          type: 'novel',
          isSandboxShowcase: true,
        },
      } as never);
    });

    // Project A's unsaved edits MUST flush to Project A (and never write to 00000)
    await waitFor(() => {
      expect(saveWritingRules).toHaveBeenCalledWith(
        pathA,
        expect.objectContaining({ bookDistributionProfile: 'dual_track_hybrid' }),
        undefined,
      );
    });
    expect(saveWritingRules.mock.calls.every(([p]) => p === pathA)).toBe(true);
    expect(await screen.findByTestId('writing-rules-sandbox-readonly-banner')).toBeInTheDocument();
  });

  it('prevents Project A in-flight save from dropping Project B load or poisoning Project B first edit, and clears pendingModeSwitch on switch', async () => {
    const pathA = 'C:/Books/RaceA';
    const pathB = 'C:/Books/RaceB';
    const rulesA = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    const rulesB = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'dual_track_hybrid',
    });

    let resolveSaveA!: (value: WritingRulesConfig) => void;
    const saveADeferred = new Promise<WritingRulesConfig>((resolve) => {
      resolveSaveA = resolve;
    });

    const saveWritingRules = vi.fn((projectPath: string, next: WritingRulesConfig) => {
      if (projectPath === pathA) return saveADeferred;
      return Promise.resolve(next);
    });
    const loadWritingRules = vi.fn(async (p: string) => (p === pathA ? rulesA : rulesB));

    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: {
        loadWritingRules,
        saveWritingRules,
        listWritingPresets: vi.fn(async () => []),
      },
      fs: { readFile: vi.fn(async () => null) },
    };

    useAppStore.setState({
      currentProject: { projectId: 'proj-race-a', name: 'Race A', path: pathA, type: 'novel' },
    } as never);

    render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(loadWritingRules).toHaveBeenCalledWith(pathA));

    // Edit Project A and trigger Save Now -> saveA is now in-flight!
    fireEvent.change(screen.getByTestId('book-distribution-select'), {
      target: { value: 'dual_track_hybrid' },
    });
    fireEvent.click(screen.getByTestId('save-writing-rules-btn'));
    await waitFor(() =>
      expect(saveWritingRules).toHaveBeenCalledWith(pathA, expect.anything(), undefined),
    );

    // Also open pendingModeSwitch dialog on Project A
    fireEvent.change(screen.getByTestId('book-distribution-select'), {
      target: { value: 'adult_native_r18' },
    });
    expect(await screen.findByTestId('confirm-content-mode-switch')).toBeInTheDocument();

    // Switch to Project B WHILE Project A's save is STILL in-flight!
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'proj-race-b', name: 'Race B', path: pathB, type: 'novel' },
      } as never);
    });

    // pendingModeSwitch MUST be cleared immediately & Project B load MUST NOT be dropped by A's in-flight save
    expect(screen.queryByTestId('confirm-content-mode-switch')).toBeNull();
    await waitFor(() => {
      expect((screen.getByTestId('book-distribution-select') as HTMLSelectElement).value).toBe(
        'dual_track_hybrid',
      );
    });

    // Now Project A's slow save resolves with public_serialized-derived config -> MUST NOT overwrite Project B or savedSeqRef!
    await act(async () => {
      resolveSaveA(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
      );
      await Promise.resolve();
    });
    expect((screen.getByTestId('book-distribution-select') as HTMLSelectElement).value).toBe(
      'dual_track_hybrid',
    );

    // First edit on Project B MUST persist cleanly (not silently skipped by stale savedSeqRef = 1)
    fireEvent.change(screen.getByTestId('book-distribution-select'), {
      target: { value: 'public_serialized' },
    });
    fireEvent.click(screen.getByTestId('save-writing-rules-btn'));
    await waitFor(() => {
      expect(saveWritingRules).toHaveBeenCalledWith(
        pathB,
        expect.objectContaining({ bookDistributionProfile: 'public_serialized' }),
        undefined,
      );
    });
  });

  it('guards same-instance A->B->A revisit against stale in-flight save seqSnapshot poisoning first edit, and blocks no-project preset hydration from overwriting opened project', async () => {
    const pathA = 'C:/Books/RevisitA';
    const pathB = 'C:/Books/RevisitB';
    const rulesA = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    const rulesB = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'dual_track_hybrid',
    });

    let resolveSaveA1!: (value: WritingRulesConfig) => void;
    const saveA1Deferred = new Promise<WritingRulesConfig>((resolve) => {
      resolveSaveA1 = resolve;
    });
    let resolveNoProjectPresets!: (value: unknown[]) => void;
    const noProjectPresetsDeferred = new Promise<unknown[]>((resolve) => {
      resolveNoProjectPresets = resolve;
    });

    let saveACallCount = 0;
    const saveWritingRules = vi.fn((projectPath: string, next: WritingRulesConfig) => {
      if (projectPath === pathA) {
        saveACallCount += 1;
        if (saveACallCount === 1) return saveA1Deferred;
      }
      return Promise.resolve(next);
    });
    const loadWritingRules = vi.fn(async (p: string) => (p === pathA ? rulesA : rulesB));
    const listWritingPresets = vi.fn((opts?: { projectDir?: string }) => {
      if (!opts?.projectDir) return noProjectPresetsDeferred;
      if (opts.projectDir === pathA) {
        return Promise.resolve([
          {
            presetId: 'preset-a-1',
            name: '项目A专属预设',
            builtIn: false,
            isAdultR18Only: false,
            tags: [],
          },
        ]);
      }
      return Promise.resolve([]);
    });

    (window as { closureDesktop?: unknown }).closureDesktop = {
      setting: {
        loadWritingRules,
        saveWritingRules,
        listWritingPresets,
      },
      fs: { readFile: vi.fn(async () => null) },
    };

    // Mount with NO project first -> slow global listWritingPresets(undefined) starts
    render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );
    await waitFor(() => expect(listWritingPresets).toHaveBeenCalledWith());

    // Open Project A (Visit 1)
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'proj-rev-a', name: 'Revisit A', path: pathA, type: 'novel' },
      } as never);
    });
    expect(await screen.findByText('项目A专属预设')).toBeInTheDocument();

    // Late no-project preset response resolves -> MUST NOT clobber Project A's presets!
    await act(async () => {
      resolveNoProjectPresets([
        {
          presetId: 'preset-stale-global',
          name: '无项目过期预设',
          builtIn: false,
          isAdultR18Only: false,
          tags: [],
        },
      ]);
      await Promise.resolve();
    });
    expect(screen.getByText('项目A专属预设')).toBeInTheDocument();
    expect(screen.queryByText('无项目过期预设')).toBeNull();

    // Visit 1 on A: edit & start slow save (seqSnapshot = 1, in-flight)
    fireEvent.change(screen.getByTestId('book-distribution-select'), {
      target: { value: 'dual_track_hybrid' },
    });
    fireEvent.click(screen.getByTestId('save-writing-rules-btn'));
    await waitFor(() => expect(saveACallCount).toBe(1));

    // Switch A -> B (Visit 2) -> back to A (Visit 3) BEFORE Visit 1's save resolves!
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'proj-rev-b', name: 'Revisit B', path: pathB, type: 'novel' },
      } as never);
    });
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'proj-rev-a', name: 'Revisit A', path: pathA, type: 'novel' },
      } as never);
    });

    // Resolve Visit 1's stale in-flight save while now in Visit 3 on A
    await act(async () => {
      resolveSaveA1(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByTestId('save-writing-rules-btn')).toBeNull());

    // Make FIRST edit on Visit 3 (dirtySeq = 1) -> MUST save (savedSeqRef must still be 0, not poisoned to 1!)
    const nextValue =
      (screen.getByTestId('book-distribution-select') as HTMLSelectElement).value ===
      'dual_track_hybrid'
        ? 'public_serialized'
        : 'dual_track_hybrid';
    fireEvent.change(screen.getByTestId('book-distribution-select'), {
      target: { value: nextValue },
    });
    fireEvent.click(screen.getByTestId('save-writing-rules-btn'));

    await waitFor(() => expect(saveACallCount).toBe(2));
    expect(saveWritingRules).toHaveBeenLastCalledWith(
      pathA,
      expect.objectContaining({ bookDistributionProfile: nextValue }),
      undefined,
    );
    await waitFor(() => expect(screen.queryByTestId('save-writing-rules-btn')).toBeNull());
  });
});

describe('Round 15 · Micro P2-1 StudioOperationPanel preserves existing asset summary on fallback landmark bind', () => {
  const PROJECT_ID = 'proj-r15-studio';
  const PROJECT_PATH = 'C:/Books/R15Studio';

  beforeEach(() => {
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    document.documentElement.dataset.motion = 'reduced';
    useToastStore.setState({ toasts: [] });
    // Two-step setState avoids projectSubscription resetting creativeFields on path change
    useAppStore.setState({
      currentProject: {
        projectId: PROJECT_ID,
        name: '星海图志',
        path: PROJECT_PATH,
        type: 'novel',
      },
    } as never);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      animationEffects: false,
      currentProject: {
        projectId: PROJECT_ID,
        name: '星海图志',
        path: PROJECT_PATH,
        type: 'novel',
      },
      creativeFields: {
        asset_cards: [{ id: 'loc-cloud-tower', type: 'location', name: '云巅古塔' }],
      },
      atlasSnapshot: null,
      atlasSnapshotProjectPath: null,
      refreshAtlasSnapshot: vi.fn(async () => null),
      visualAssets: [],
    } as never);
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.motion;
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    vi.restoreAllMocks();
  });

  function makeStudioAndHistory() {
    const historyEntry = {
      handle: { operationId: 'op-r15-1', conversationId: 'conv-r15-1' },
      contextSourceId: 'asset-card:loc-cloud-tower',
      start: {
        operationId: 'op-r15-1',
        purpose: 'location',
      },
    };
    const studio: ImageStudioView = {
      binding: { closureProjectId: PROJECT_ID, hostSessionId: 'hs-1', documentId: 'doc-1' },
      revision: 1,
      projectRevision: 1,
      workbench: { version: 2, tabs: [], activeTabId: '' },
      media: [
        {
          assetId: 'asset-img-r15',
          version: 1,
          sha256: 'sha-r15-1',
          relativePath: 'assets/images/cloud-tower.png',
          mimeType: 'image/png',
          width: 832,
          height: 1216,
          stage: 'indexed',
          provenance: { sourceName: 'cloud-tower.png', receivedAt: '2026-11-26T00:00:00Z' },
        },
      ],
      uses: [],
      usageTargets: [],
      sourceEntries: [],
      operations: { entries: [historyEntry as never], hasMore: false },
    };
    const restoredOperationView = {
      handle: historyEntry.handle,
      revision: 1,
      phase: 'completed',
      target: {
        connectionId: 'conn-1',
        modelId: 'm1',
        configurationRevision: 'r1',
        executionIdentity: 'e1',
      },
      requestedCount: 1,
      receivedCount: 1,
      importedCount: 1,
      maxImages: 4,
      remainingImages: 3,
      attempts: [],
      candidates: [
        {
          candidateId: 'cand-r15-1',
          directionId: 'dir-1',
          sampleId: 's1',
          status: 'imported',
          assetId: 'asset-img-r15',
          assetVersion: 1,
          contentHash: 'sha-r15-1',
        },
      ],
    };
    return { historyEntry, studio, restoredOperationView };
  }

  it('preserves existing summary and updates existing landmark token instead of overwriting with undefined', async () => {
    const { historyEntry, studio, restoredOperationView } = makeStudioAndHistory();
    let storedAssets: AssetRecord[] = [
      {
        assetId: 'asset-img-r15',
        projectId: PROJECT_ID,
        assetType: 'image',
        assetName: '云巅古塔外景',
        assetGroup: '场景',
        assetStatus: 'active',
        relativePath: 'assets/images/cloud-tower.png',
        summary: '雪夜城楼，主角初遇地点',
        version: 1,
        updatedAt: '2026-11-26T00:00:00Z',
      },
    ];
    const listAssetsMock = vi.fn(async () => storedAssets);
    const updateAssetMock = vi.fn(
      async (_pid: string, assetId: string, patch: { summary?: string }) => {
        storedAssets = storedAssets.map((a) =>
          a.assetId === assetId ? { ...a, summary: patch.summary } : a,
        );
      },
    );

    (window as { closureDesktop?: unknown }).closureDesktop = {
      imageStudio: {
        request: vi.fn(async (req: { action: string }) => {
          if (req.action === 'operation') {
            return { ok: true, data: restoredOperationView, view: studio };
          }
          return { ok: true, data: null, view: studio };
        }),
      },
      assets: {
        listAssets: listAssetsMock,
        updateAsset: updateAssetMock,
      },
    };

    render(
      <FluentProvider theme={webLightTheme}>
        <StudioOperationPanel
          projectPath={PROJECT_PATH}
          studio={studio}
          config={{ keys: [] }}
          blocked={false}
          saveDraft={vi.fn(async () => studio)}
          publish={vi.fn()}
          setBusy={vi.fn()}
          pendingSubmission={null}
          setPendingSubmission={vi.fn()}
          openContext={vi.fn(async () => undefined)}
          saveReference={vi.fn(async () => undefined)}
          openManual={vi.fn()}
          manageConnection={vi.fn()}
          t={tZh}
        />
      </FluentProvider>,
    );

    const historySelect = screen.getByLabelText(
      tZh('imageStudio.operation.history'),
    ) as HTMLSelectElement;
    fireEvent.change(historySelect, { target: { value: JSON.stringify(historyEntry.handle) } });
    fireEvent.click(screen.getByRole('button', { name: tZh('imageStudio.operation.restore') }));

    const bindBtn = await screen.findByTestId('studio-bind-atlas-landmark-cand-r15-1');
    fireEvent.click(bindBtn);

    const dialog = await screen.findByTestId('studio-bind-landmark-dialog');
    fireEvent.click(within(dialog).getByTestId('studio-atlas-landmark-confirm-btn'));

    await waitFor(() => expect(updateAssetMock).toHaveBeenCalledTimes(1));
    expect(listAssetsMock).toHaveBeenCalledWith(PROJECT_ID);
    expect(updateAssetMock).toHaveBeenCalledWith(PROJECT_ID, 'asset-img-r15', {
      summary: '雪夜城楼，主角初遇地点\n[atlas-landmark:loc-cloud-tower|云巅古塔]',
    });

    // Re-binding when summary already contains a landmark token replaces only the token and keeps existing text
    storedAssets = [
      {
        ...storedAssets[0]!,
        summary: '雪夜城楼，主角初遇地点\n[atlas-landmark:old-loc|旧塔]',
      },
    ];
    fireEvent.click(screen.getByTestId('studio-bind-atlas-landmark-cand-r15-1'));
    const dialog2 = await screen.findByTestId('studio-bind-landmark-dialog');
    fireEvent.click(within(dialog2).getByTestId('studio-atlas-landmark-confirm-btn'));

    await waitFor(() => expect(updateAssetMock).toHaveBeenCalledTimes(2));
    expect(updateAssetMock).toHaveBeenLastCalledWith(PROJECT_ID, 'asset-img-r15', {
      summary: '雪夜城楼，主角初遇地点\n[atlas-landmark:loc-cloud-tower|云巅古塔]',
    });

    // Empty / absent summary writes just the clean landmark token without leading blank line
    storedAssets = [
      {
        ...storedAssets[0]!,
        summary: undefined,
      },
    ];
    fireEvent.click(screen.getByTestId('studio-bind-atlas-landmark-cand-r15-1'));
    const dialog3 = await screen.findByTestId('studio-bind-landmark-dialog');
    fireEvent.click(within(dialog3).getByTestId('studio-atlas-landmark-confirm-btn'));

    await waitFor(() => expect(updateAssetMock).toHaveBeenCalledTimes(3));
    expect(updateAssetMock).toHaveBeenLastCalledWith(PROJECT_ID, 'asset-img-r15', {
      summary: '[atlas-landmark:loc-cloud-tower|云巅古塔]',
    });
  });

  it('normalizes relativePath fallback to update matched DB assetId & event detail, and aborts stale writes/toasts on project switch or unmount', async () => {
    const { historyEntry, studio, restoredOperationView } = makeStudioAndHistory();
    // Candidate assetId is 'asset-img-r15', while project_assets DB row has different UUID 'db-uuid-777' and Windows-formatted relativePath
    const dbRow: AssetRecord = {
      assetId: 'db-uuid-777',
      projectId: PROJECT_ID,
      assetType: 'image',
      assetName: '云巅古塔导入稿',
      assetGroup: '场景',
      assetStatus: 'active',
      relativePath: './ASSETS\\Images\\Cloud-Tower.PNG',
      summary: '手写风物志描述',
      version: 1,
      updatedAt: '2026-11-26T00:00:00Z',
    };
    const listAssetsMock = vi.fn(async () => [dbRow]);
    const updateAssetMock = vi.fn(async () => undefined);
    const boundEvents: Array<Record<string, unknown>> = [];
    const onBound = (ev: Event) => {
      boundEvents.push((ev as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener('closure:atlas-landmark-bound', onBound);

    (window as { closureDesktop?: unknown }).closureDesktop = {
      imageStudio: {
        request: vi.fn(async (req: { action: string }) => {
          if (req.action === 'operation') {
            return { ok: true, data: restoredOperationView, view: studio };
          }
          return { ok: true, data: null, view: studio };
        }),
      },
      assets: {
        listAssets: listAssetsMock,
        updateAsset: updateAssetMock,
      },
    };

    try {
      const { unmount } = render(
        <FluentProvider theme={webLightTheme}>
          <StudioOperationPanel
            projectPath={PROJECT_PATH}
            studio={studio}
            config={{ keys: [] }}
            blocked={false}
            saveDraft={vi.fn(async () => studio)}
            publish={vi.fn()}
            setBusy={vi.fn()}
            pendingSubmission={null}
            setPendingSubmission={vi.fn()}
            openContext={vi.fn(async () => undefined)}
            saveReference={vi.fn(async () => undefined)}
            openManual={vi.fn()}
            manageConnection={vi.fn()}
            t={tZh}
          />
        </FluentProvider>,
      );

      const historySelect = screen.getByLabelText(
        tZh('imageStudio.operation.history'),
      ) as HTMLSelectElement;
      fireEvent.change(historySelect, { target: { value: JSON.stringify(historyEntry.handle) } });
      fireEvent.click(screen.getByRole('button', { name: tZh('imageStudio.operation.restore') }));

      // 1) Normalized relativePath hits 'db-uuid-777' -> updateAsset AND CustomEvent use matched DB assetId & preserve summary
      fireEvent.click(await screen.findByTestId('studio-bind-atlas-landmark-cand-r15-1'));
      const dialog = await screen.findByTestId('studio-bind-landmark-dialog');
      fireEvent.click(within(dialog).getByTestId('studio-atlas-landmark-confirm-btn'));

      await waitFor(() => expect(updateAssetMock).toHaveBeenCalledTimes(1));
      expect(updateAssetMock).toHaveBeenCalledWith(PROJECT_ID, 'db-uuid-777', {
        summary: '手写风物志描述\n[atlas-landmark:loc-cloud-tower|云巅古塔]',
      });
      expect(boundEvents).toHaveLength(1);
      expect(boundEvents[0]).toMatchObject({
        projectPath: PROJECT_PATH,
        assetId: 'db-uuid-777',
        targetId: 'loc-cloud-tower',
      });

      // 2) Switching project while listAssets is in-flight aborts updateAsset, event, and toast
      let resolvePendingList!: (rows: AssetRecord[]) => void;
      listAssetsMock.mockImplementationOnce(
        () =>
          new Promise<AssetRecord[]>((resolve) => {
            resolvePendingList = resolve;
          }),
      );
      useToastStore.setState({ toasts: [] });
      fireEvent.click(screen.getByTestId('studio-bind-atlas-landmark-cand-r15-1'));
      const dialog2 = await screen.findByTestId('studio-bind-landmark-dialog');
      fireEvent.click(within(dialog2).getByTestId('studio-atlas-landmark-confirm-btn'));
      await waitFor(() => expect(listAssetsMock).toHaveBeenCalledTimes(2));

      act(() => {
        useAppStore.setState({
          currentProject: {
            projectId: 'proj-other',
            name: 'Other',
            path: 'C:/Books/OtherProject',
            type: 'novel',
          },
        } as never);
      });
      await act(async () => {
        resolvePendingList([dbRow]);
        await Promise.resolve();
      });
      expect(updateAssetMock).toHaveBeenCalledTimes(1);
      expect(boundEvents).toHaveLength(1);
      expect(useToastStore.getState().toasts).toHaveLength(0);

      // 3) Unmounting while updateAsset is in-flight skips event and toast
      act(() => {
        useAppStore.setState({
          currentProject: {
            projectId: PROJECT_ID,
            name: '星海图志',
            path: PROJECT_PATH,
            type: 'novel',
          },
        } as never);
      });
      act(() => {
        useAppStore.setState({
          creativeFields: {
            asset_cards: [{ id: 'loc-cloud-tower', type: 'location', name: '云巅古塔' }],
          },
        } as never);
      });
      let resolvePendingUpdate!: () => void;
      updateAssetMock.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePendingUpdate = resolve;
          }),
      );
      fireEvent.click(screen.getByTestId('studio-bind-atlas-landmark-cand-r15-1'));
      const dialog3 = await screen.findByTestId('studio-bind-landmark-dialog');
      fireEvent.click(within(dialog3).getByTestId('studio-atlas-landmark-confirm-btn'));
      await waitFor(() => expect(updateAssetMock).toHaveBeenCalledTimes(2));

      unmount();
      await act(async () => {
        resolvePendingUpdate();
        await Promise.resolve();
      });
      expect(boundEvents).toHaveLength(1);
      expect(useToastStore.getState().toasts).toHaveLength(0);
    } finally {
      window.removeEventListener('closure:atlas-landmark-bound', onBound);
    }
  });
});
