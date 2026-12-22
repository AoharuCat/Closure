import fs from 'node:fs';
import path from 'node:path';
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
import {
  DEFAULT_ALL_AGES_TRACK_POLICY,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  DEFAULT_R18_TRACK_POLICY,
  patchTavernBindingForTrack,
  resolveTavernTrackConfig,
  type ApiKeyEntry,
  type EnhancedGenerationConfig,
  type ModelConfig,
  type TavernProjectBinding,
  type TavernQueryRequest,
  type TavernQueryResult,
} from '@closure/shared-contracts';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { MotionProvider } from '../src/shared/components/motion';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { SettingsExpander } from '../src/shared/components/settings/SettingsCard';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  __resetTavernCompatStoreForTest,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import { RolesEnhancedGenerationGroup } from '../src/features/model-settings/RolesEnhancedGenerationGroup';
import {
  __resetCliDiscoveryCacheForTest,
  invalidateCliDiscoverySnapshotCache,
  useCliModelDiscovery,
} from '../src/features/model-settings/useCliModelDiscovery';
import { createDefaultTavernBinding } from '../src/features/tavern-compat/tavernCompatConstants';
import { TavernWorkbenchDialog } from '../src/features/tavern-compat/TavernWorkbenchDialog';

const UI_SRC_ROOT = path.resolve(__dirname, '../src');
const PROJECT_PATH = 'C:/books/wave-b2-guard';
const SHA = 'c'.repeat(64);
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

const wrapUi = (ui: React.ReactElement) =>
  render(
    <FluentProvider theme={webLightTheme}>
      <MotionProvider>{ui}</MotionProvider>
    </FluentProvider>,
  );

function makeModelConfig(enhanced?: Partial<EnhancedGenerationConfig>): ModelConfig {
  return {
    keys: [],
    taskModels: {},
    enhancedGeneration: {
      ...structuredClone(DEFAULT_ENHANCED_GENERATION_CONFIG),
      ...enhanced,
    },
  } as unknown as ModelConfig;
}

describe('Wave B2: Anti-Fragmentation, Per-Track Isolation & Perf Guardrails', () => {
  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    __resetTavernCompatStoreForTest();
    useModalStackStore.setState({ entries: [] });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectOpenEpoch: 1,
      currentProject: { projectId: 'b2', name: 'Wave B2', path: PROJECT_PATH } as never,
      projectWritingRulesByPath: {},
      modelConfig: makeModelConfig(),
    });
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: TavernQueryRequest): Promise<TavernQueryResult> => {
          if (req.kind === 'overview') {
            return {
              kind: 'overview',
              moduleUnlocked: true,
              presets: [],
              scripts: [],
              regexSets: [],
              binding: createDefaultTavernBinding(),
            };
          }
          if (req.kind === 'project_binding') {
            return { kind: 'project_binding', binding: createDefaultTavernBinding() };
          }
          return { kind: 'diagnostics', entries: [] };
        }),
        tavernSaveProjectBinding: vi.fn(async (req: { binding: TavernProjectBinding }) => ({
          ok: true as const,
          binding: req.binding,
        })),
      },
      fs: { readFile: vi.fn(async () => null) },
    });
  });

  afterEach(() => {
    cleanup();
    __resetTavernCompatStoreForTest();
    useModalStackStore.setState({ entries: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.motion;
  });

  it('enforces execution mode card DOM order [tagged-direct, tavern-compat, tvd], removes redundant track switches, and auto-syncs track enabled', async () => {
    const saveMock = vi.fn(async (req: { binding: TavernProjectBinding }) => ({
      ok: true as const,
      binding: req.binding,
    }));
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: TavernQueryRequest): Promise<TavernQueryResult> => {
          if (req.kind === 'overview') {
            return {
              kind: 'overview',
              moduleUnlocked: true,
              presets: [],
              scripts: [],
              regexSets: [],
              binding: createDefaultTavernBinding(),
            };
          }
          if (req.kind === 'project_binding') {
            return { kind: 'project_binding', binding: createDefaultTavernBinding() };
          }
          return { kind: 'diagnostics', entries: [] };
        }),
        tavernSaveProjectBinding: saveMock,
      },
      fs: { readFile: vi.fn(async () => null) },
    });

    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      boundProjectPath: PROJECT_PATH,
      projectBinding: createDefaultTavernBinding(),
    });
    useAppStore.setState({
      projectWritingRulesByPath: {
        [PROJECT_PATH]: { bookDistributionProfile: 'dual_track_hybrid' } as never,
      },
    });

    const config = makeModelConfig({
      tracks: {
        allAges: {
          ...structuredClone(DEFAULT_ALL_AGES_TRACK_POLICY),
          executionMode: 'tavern-compat',
        },
        r18: {
          ...structuredClone(DEFAULT_R18_TRACK_POLICY),
          executionMode: 'tavern-compat',
        },
      },
    });
    wrapUi(
      <RolesEnhancedGenerationGroup t={tZh} modelConfig={config} save={vi.fn(async () => true)} />,
    );

    const radios = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '.enhanced-execution-mode-group input[type="radio"]',
      ),
    ).map((el) => el.value);
    expect(radios).toEqual(['tagged-direct', 'tavern-compat', 'tvd']);

    // Conflicting secondary track switches are gone on both tracks.
    expect(screen.queryByTestId('tavern-track-all-ages-switch')).toBeNull();
    expect(screen.queryByTestId('tavern-track-r18-switch')).toBeNull();

    // Legacy `tavern-compat` with `enabled: false` auto-backfills `enabled: true` for current track only.
    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(1);
    });
    expect(saveMock.mock.calls[0]?.[0]?.binding.tracks?.allAges?.enabled).toBe(true);
    expect(saveMock.mock.calls[0]?.[0]?.binding.tracks?.r18?.enabled).toBe(false);

    // Switching all-ages away from `tavern-compat` disables BOTH global and project override layers without touching r18.
    const bothTracksOn = patchTavernBindingForTrack(
      patchTavernBindingForTrack(createDefaultTavernBinding(), 'all_ages', { enabled: true }),
      'r18',
      { enabled: true },
    );
    useTavernCompatStore.setState({
      globalBinding: bothTracksOn,
      projectBinding: bothTracksOn,
      hasProjectOverride: true,
      editingScope: 'global',
    });
    saveMock.mockClear();
    fireEvent.click(screen.getByRole('radio', { name: /无审查\/低审查模型直出/ }));
    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(2);
    });
    const calls = saveMock.mock.calls.map(
      (c) => c[0] as { scope?: string; binding: TavernProjectBinding },
    );
    expect(calls[0]?.scope).toBe('global');
    expect(calls[0]?.binding.tracks?.allAges?.enabled).toBe(false);
    expect(calls[0]?.binding.tracks?.r18?.enabled).toBe(true);
    expect(calls[1]?.scope).toBe('project');
    expect(calls[1]?.binding.tracks?.allAges?.enabled).toBe(false);
    expect(calls[1]?.binding.tracks?.r18?.enabled).toBe(true);
  });

  it('never creates a project override when leaving tavern-compat without one, and renders unlock notice with no project open', async () => {
    const saveMock = vi.fn(async (req: { scope?: string; binding: TavernProjectBinding }) => ({
      ok: true as const,
      binding: req.binding,
    }));
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async () => ({ kind: 'diagnostics', entries: [] })),
        tavernSaveProjectBinding: saveMock,
      },
      fs: { readFile: vi.fn(async () => null) },
    });

    // 1. Project inheriting global (`hasProjectOverride: false`) leaving tavern-compat writes ONLY global.
    const globalAllAgesOn = patchTavernBindingForTrack(createDefaultTavernBinding(), 'all_ages', {
      enabled: true,
    });
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      boundProjectPath: PROJECT_PATH,
      globalBinding: globalAllAgesOn,
      projectBinding: globalAllAgesOn,
      hasProjectOverride: false,
      editingScope: 'project',
    });
    const config = makeModelConfig({
      tracks: {
        allAges: {
          ...structuredClone(DEFAULT_ALL_AGES_TRACK_POLICY),
          executionMode: 'tavern-compat',
        },
        r18: structuredClone(DEFAULT_R18_TRACK_POLICY),
      },
    });
    const inheritedView = wrapUi(
      <RolesEnhancedGenerationGroup t={tZh} modelConfig={config} save={vi.fn(async () => true)} />,
    );
    fireEvent.click(screen.getByRole('radio', { name: /无审查\/低审查模型直出/ }));
    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(1);
    });
    expect(saveMock.mock.calls[0]?.[0]?.scope).toBe('global');
    expect(saveMock.mock.calls[0]?.[0]?.binding.tracks?.allAges?.enabled).toBe(false);
    inheritedView.unmount();

    // 2. No open project (`!projectPath`) + locked disclaimer (`!moduleUnlocked`) still renders unlock notice & button.
    saveMock.mockClear();
    useAppStore.setState({ currentProject: null, projectWritingRulesByPath: {} });
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: false,
      boundProjectPath: null,
      projectBinding: null,
      hasProjectOverride: false,
      editingScope: 'global',
      globalBinding: createDefaultTavernBinding(),
    });
    wrapUi(
      <RolesEnhancedGenerationGroup t={tZh} modelConfig={config} save={vi.fn(async () => true)} />,
    );
    expect(screen.getByTestId('tavern-no-project-notice')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-module-locked-notice')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-unlock-module-btn')).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('renders accurate project profile badges and enforces pure all-ages protection in R18 tab', async () => {
    const saveMock = vi.fn(async (req: { binding: TavernProjectBinding }) => ({
      ok: true as const,
      binding: req.binding,
    }));
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async () => ({ kind: 'diagnostics', entries: [] })),
        tavernSaveProjectBinding: saveMock,
      },
      fs: { readFile: vi.fn(async () => null) },
    });

    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      boundProjectPath: PROJECT_PATH,
      editingScope: 'project',
      projectBinding: createDefaultTavernBinding(),
    });

    // 1. Pure all-ages (`public_serialized`)
    useAppStore.setState({
      projectWritingRulesByPath: {
        [PROJECT_PATH]: { bookDistributionProfile: 'public_serialized' } as never,
      },
    });
    const first = wrapUi(
      <RolesEnhancedGenerationGroup
        t={tZh}
        modelConfig={makeModelConfig()}
        save={vi.fn(async () => true)}
      />,
    );
    expect(screen.getAllByTestId('enhanced-track-tab-all-ages-project-badge')[0]).toHaveTextContent(
      '当前作品',
    );
    expect(screen.queryByTestId('enhanced-track-tab-r18-project-badge')).toBeNull();

    // Switch to R18 tab (default executionMode = 'tavern-compat') -> blocked notice, disabled controls, NO auto-enable write
    fireEvent.click(screen.getByTestId('enhanced-track-tab-r18'));
    expect(screen.getByTestId('tavern-r18-blocked-all-ages-notice')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-activation-always_on')).toBeDisabled();
    expect(screen.getByTestId('tavern-open-workbench-btn')).toBeDisabled();
    expect(saveMock).not.toHaveBeenCalled();
    first.unmount();

    // 2. Dual-track (`dual_track_hybrid`)
    useAppStore.setState({
      projectWritingRulesByPath: {
        [PROJECT_PATH]: { bookDistributionProfile: 'dual_track_hybrid' } as never,
      },
    });
    const second = wrapUi(
      <RolesEnhancedGenerationGroup
        t={tZh}
        modelConfig={makeModelConfig({
          tracks: {
            allAges: {
              ...structuredClone(DEFAULT_ALL_AGES_TRACK_POLICY),
              executionMode: 'tavern-compat',
            },
            r18: structuredClone(DEFAULT_R18_TRACK_POLICY),
          },
        })}
        save={vi.fn(async () => true)}
      />,
    );
    expect(screen.getAllByTestId('enhanced-track-tab-all-ages-project-badge')[0]).toHaveTextContent(
      '当前·正文',
    );
    expect(screen.getAllByTestId('enhanced-track-tab-r18-project-badge')[0]).toHaveTextContent(
      '当前·番外',
    );
    fireEvent.click(screen.getByTestId('enhanced-track-tab-r18'));
    expect(screen.queryByTestId('tavern-r18-blocked-all-ages-notice')).toBeNull();
    await waitFor(() => {
      expect(screen.getByTestId('tavern-activation-always_on')).not.toBeDisabled();
    });
    second.unmount();

    // 3. Pure R18 (`adult_native_r18`)
    useAppStore.setState({
      projectWritingRulesByPath: {
        [PROJECT_PATH]: { bookDistributionProfile: 'adult_native_r18' } as never,
      },
    });
    wrapUi(
      <RolesEnhancedGenerationGroup
        t={tZh}
        modelConfig={makeModelConfig()}
        save={vi.fn(async () => true)}
      />,
    );
    expect(screen.queryByTestId('enhanced-track-tab-all-ages-project-badge')).toBeNull();
    expect(screen.getAllByTestId('enhanced-track-tab-r18-project-badge')[0]).toHaveTextContent(
      '当前作品',
    );
    await waitFor(() => {
      expect(screen.getByTestId('tavern-activation-always_on')).not.toBeDisabled();
    });
  });

  it('isolates TavernWorkbenchDialog edits on r18 track without mutating allAges track', async () => {
    const initialBinding = patchTavernBindingForTrack(createDefaultTavernBinding(), 'all_ages', {
      enabled: true,
      activePresetId: 'preset-all-ages',
      promptEnabledOverrides: { keep_me: true },
    });
    let savedBinding: TavernProjectBinding | null = null;
    const saveMock = vi.fn(async (req: { binding: TavernProjectBinding }) => {
      savedBinding = req.binding;
      return { ok: true as const, binding: req.binding };
    });
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: TavernQueryRequest): Promise<TavernQueryResult> => {
          if (req.kind === 'overview') {
            return {
              kind: 'overview',
              moduleUnlocked: true,
              presets: [
                {
                  id: 'preset-all-ages',
                  name: 'AllAges Preset',
                  promptCount: 1,
                  embeddedRegexCount: 0,
                  embeddedScriptCount: 0,
                  sha256: SHA,
                  importedAt: '2026-12-13T00:00:00Z',
                  originalFilename: 'aa.json',
                },
                {
                  id: 'preset-r18',
                  name: 'R18 Preset',
                  promptCount: 1,
                  embeddedRegexCount: 0,
                  embeddedScriptCount: 0,
                  sha256: SHA,
                  importedAt: '2026-12-13T00:00:00Z',
                  originalFilename: 'r18.json',
                },
              ],
              scripts: [],
              regexSets: [],
              binding: initialBinding,
            };
          }
          if (req.kind === 'project_binding') {
            return { kind: 'project_binding', binding: initialBinding };
          }
          return { kind: 'diagnostics', entries: [] };
        }),
        tavernSaveProjectBinding: saveMock,
      },
    });
    useTavernCompatStore.setState({
      boundProjectPath: PROJECT_PATH,
      projectBinding: initialBinding,
    });

    wrapUi(
      <TavernWorkbenchDialog
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        track="r18"
        isSandboxShowcase={false}
      />,
    );

    const badge = await screen.findByTestId('tavern-workbench-track-badge');
    expect(badge).toHaveAttribute('data-track', 'r18');

    const presetSelect = await screen.findByLabelText(
      tZh('tavernCompat.workbench.activePresetLabel'),
    );
    fireEvent.change(presetSelect, { target: { value: 'preset-r18' } });

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(savedBinding).not.toBeNull();
    expect(resolveTavernTrackConfig(savedBinding, 'r18').activePresetId).toBe('preset-r18');
    expect(resolveTavernTrackConfig(savedBinding, 'all_ages').activePresetId).toBe(
      'preset-all-ages',
    );
    expect(resolveTavernTrackConfig(savedBinding, 'all_ages').promptEnabledOverrides).toEqual({
      keep_me: true,
    });
  });

  it('lazy-mounts SettingsDialog and collapsed SettingsExpander bodies, and syncs body.closure-has-modal', async () => {
    const childSpy = vi.fn(() => <div data-testid="lazy-expander-body">Mounted Body</div>);
    const expView = wrapUi(
      <SettingsExpander header="Lazy Expander" defaultExpanded={false}>
        {childSpy}
      </SettingsExpander>,
    );
    expect(childSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('lazy-expander-body')).toBeNull();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(childSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('lazy-expander-body')).toBeInTheDocument();
    expView.unmount();

    const closed = wrapUi(<SettingsDialog open={false} onClose={vi.fn()} />);
    expect(closed.container.querySelector('.closure-settings-dialog')).toBeNull();
    expect(document.body.classList.contains('closure-has-modal')).toBe(false);
    closed.unmount();

    const opened = wrapUi(<SettingsDialog open={true} onClose={vi.fn()} />);
    await waitFor(() => expect(document.body.classList.contains('closure-has-modal')).toBe(true));
    opened.unmount();
    expect(document.body.classList.contains('closure-has-modal')).toBe(false);

    // useCliModelDiscovery caches snapshots across remounts within TTL
    const discoverMock = vi.fn(async () => ({
      protocol: 'antigravity-cli' as const,
      status: 'ready' as const,
      checkedAt: Date.now(),
      models: [
        { id: 'gemini-4-neon-xhigh', name: 'Neon XHigh', availability: 'available' as const },
      ],
    }));
    vi.stubGlobal('closureDesktop', { models: { discoverCliProvider: discoverMock } });
    __resetCliDiscoveryCacheForTest();
    const cliKeys: ApiKeyEntry[] = [
      { id: 'k-agy', name: 'AGY', protocol: 'antigravity-cli', models: [] },
    ];
    const h1 = renderHook(() => useCliModelDiscovery(cliKeys));
    await waitFor(() => expect(h1.result.current['k-agy']?.status).toBe('ready'));
    expect(discoverMock).toHaveBeenCalledTimes(1);
    h1.unmount();
    const h2 = renderHook(() => useCliModelDiscovery(cliKeys));
    expect(h2.result.current['k-agy']?.status).toBe('ready');
    expect(discoverMock).toHaveBeenCalledTimes(1);

    discoverMock.mockResolvedValueOnce({
      protocol: 'antigravity-cli',
      status: 'catalog',
      version: '1.6.0',
      checkedAt: Date.now(),
      models: [],
    });
    act(() => {
      invalidateCliDiscoverySnapshotCache('k-agy');
    });
    await waitFor(() => expect(h2.result.current['k-agy']?.status).toBe('catalog'));
    expect(discoverMock).toHaveBeenCalledTimes(2);
    expect(discoverMock).toHaveBeenLastCalledWith({
      protocol: 'antigravity-cli',
      forceRefresh: true,
    });
    h2.unmount();
  });

  it('enforces static guardrails: SettingsDialog lazy pages + inertTrapFocus, no body:has dialog, exclusive patchTavernBindingForTrack writes', () => {
    const settingsSrc = fs.readFileSync(
      path.join(UI_SRC_ROOT, 'shared/components/SettingsDialog.tsx'),
      'utf8',
    );
    const lazyPagesSrc = fs.readFileSync(
      path.join(UI_SRC_ROOT, 'shared/components/settings/settingsLazyPages.ts'),
      'utf8',
    );
    // SettingsDialog may only import lazy page wrappers from ./settings/settingsLazyPages, never concrete page modules directly.
    expect(settingsSrc).not.toMatch(
      /^import\s+(?!type\b)\{[^}]*SettingsPage\b[^}]*\}\s+from\s+['"](?!\.\/settings\/settingsLazyPages['"])/m,
    );
    const lazyMatches = lazyPagesSrc.match(/=\s*lazy\(\s*\(\)\s*=>/g) ?? [];
    expect(lazyMatches.length).toBeGreaterThanOrEqual(15);
    expect(settingsSrc).toContain('inertTrapFocus={true}');

    const workspaceCss = fs.readFileSync(
      path.join(UI_SRC_ROOT, 'shared/styles/layout/workspace.css'),
      'utf8',
    );
    expect(workspaceCss).not.toContain('body:has([role="dialog"]');
    expect(workspaceCss).toContain('body.closure-has-modal');

    const overridesSrc = fs.readFileSync(
      path.join(UI_SRC_ROOT, 'features/tavern-compat/tavernBindingOverrides.ts'),
      'utf8',
    );
    expect(overridesSrc).toContain('patchTavernBindingForTrack');
    const trackedWriteFiles = [
      'features/tavern-compat/TavernEnhancedModeSlot.tsx',
      'features/tavern-compat/TavernWorkbenchDialog.tsx',
      'features/tavern-compat/TavernPresetOrderTab.tsx',
      'features/tavern-compat/TavernRoutingMatrixTab.tsx',
      'features/tavern-compat/TavernScriptsAndRegexTab.tsx',
      'features/tavern-compat/TavernInlineCustomPromptCard.tsx',
      'features/tavern-compat/TavernMacroVarsSection.tsx',
      'features/tavern-compat/useTavernPresetOrderActions.ts',
      'features/tavern-compat/useTavernRegexActions.ts',
    ];
    for (const rel of trackedWriteFiles) {
      const src = fs.readFileSync(path.join(UI_SRC_ROOT, rel), 'utf8');
      expect(
        src.includes('patchTavernBindingForTrack') ||
          src.includes('persistTavernScopedBindingPatch'),
        `${rel} must persist via patchTavernBindingForTrack or persistTavernScopedBindingPatch`,
      ).toBe(true);
      expect(
        src,
        `${rel} must not spread raw base binding with top-level activePresetId`,
      ).not.toMatch(/\{\s*\.\.\.(?:base|previous|effectiveBinding),\s*activePresetId:/);
    }
  });
});
