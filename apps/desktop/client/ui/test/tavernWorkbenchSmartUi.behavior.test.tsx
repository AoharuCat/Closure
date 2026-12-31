import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  TavernDryRunPresetResult,
  TavernPresetAsset,
  TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { MotionProvider } from '../src/shared/components/motion';
import { AppConfirmDialog } from '../src/shared/components/shells';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  __resetTavernCompatStoreForTest,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import {
  createDefaultTavernBinding,
  TAVERN_ROLE_ORDER,
} from '../src/features/tavern-compat/tavernCompatConstants';
import { TavernPresetOrderTab } from '../src/features/tavern-compat/TavernPresetOrderTab';
import { TavernRoutingMatrixTab } from '../src/features/tavern-compat/TavernRoutingMatrixTab';

const PROJECT_PATH = 'C:/books/smart-ui-t2';
const SHA = 'c'.repeat(64);

const mkDryRunEntry = (
  identifier: string,
  name: string,
  status: TavernDryRunPresetResult['entries'][number]['status'],
  realTokens: number,
  charCount: number,
  previewText: string,
  annotation?: Record<string, unknown>,
  extra?: Partial<TavernDryRunPresetResult['entries'][number]>,
): TavernDryRunPresetResult['entries'][number] => ({
  identifier,
  name,
  role: 'system',
  enabled: status !== 'disabled' && status !== 'detached',
  isMarker: false,
  inPromptOrder: status !== 'detached',
  status,
  realTokens,
  charCount,
  previewText,
  ...(annotation ? { annotation: { identifier, ...annotation } as never } : {}),
  ...extra,
});

const wrapUi = (ui: React.ReactElement) =>
  render(
    <FluentProvider theme={webLightTheme}>
      <MotionProvider>
        {ui}
        <AppConfirmDialog />
      </MotionProvider>
    </FluentProvider>,
  );

const makePreset = (): TavernPresetAsset => ({
  id: 'preset-ny',
  name: 'NY Smart Test Preset',
  prompts: [
    {
      identifier: 'jb_main',
      name: 'Ny-Gemini越狱',
      role: 'system',
      content: 'Fictional novel framing.',
    },
    { identifier: 'lwb_story_outline', name: '剧情地图', role: 'system', content: '' },
    {
      identifier: 'charDescription',
      name: 'Char Description',
      role: 'system',
      marker: true,
      content: '',
    },
    { identifier: 'xml_open_user', name: '<user>', role: 'system', content: '<user>' },
    {
      identifier: 'rp_hijack',
      name: '抢话',
      role: 'system',
      content: 'Avoid taking over {{user}} turn.',
    },
    { identifier: 'detached_extra', name: 'G向开关', role: 'system', content: 'Detached prompt.' },
  ],
  prompt_order: [
    {
      character_id: 100001,
      order: ['jb_main', 'lwb_story_outline', 'charDescription', 'xml_open_user', 'rp_hijack'].map(
        (identifier) => ({ identifier, enabled: true }),
      ),
    },
  ],
  detectedExtensions: [
    {
      kind: 'xiaobai_ext',
      name: 'LittleWhiteBox (xiaobai_ext)',
      location: 'prompt_order[*].xiaobai_ext',
      handling: 'skipped_advisory',
      itemCount: 8,
      sizeBytes: 1_500_000,
      blockedTargets: [],
      summary: '已跳过小白X共 8 项扩展：含 2 项配置选项盒与 6 项重合定时任务。',
    },
  ],
  sampling: {},
  embeddedRegexScripts: [],
  embeddedScripts: [],
  sha256: SHA,
  importedAt: '2026-12-25T12:00:00Z',
  originalFilename: 'ny-test.json',
});

const makeDryRun = (): TavernDryRunPresetResult => ({
  presetId: 'preset-ny',
  presetSha256: SHA,
  track: 'all_ages',
  selectedOrderCharacterId: 100001,
  totalTokens: 520,
  staticPrefixTokens: 420,
  dynamicTokens: 100,
  chatHistoryTokens: 0,
  focusCharName: '林晚',
  userPersonaName: '作者',
  entries: [
    mkDryRunEntry('jb_main', 'Ny-Gemini越狱', 'active', 140, 24, 'Framing.', {
      functionalCategory: 'jailbreak_collab',
      effectiveness: 'effective',
      reason: '核心破限词条。',
      source: 'decision_model',
    }),
    mkDryRunEntry('lwb_story_outline', '剧情地图', 'active', 0, 0, '', {
      functionalCategory: 'broken_extension',
      effectiveness: 'inert_extension',
      recommendedEnabled: false,
      reason: '依赖小白X扩展。',
      source: 'decision_model',
    }),
    mkDryRunEntry(
      'charDescription',
      'Char Description',
      'active',
      280,
      400,
      '林晚档案',
      {
        functionalCategory: 'st_marker',
        effectiveness: 'inert_marker',
        reason: '内置锚点。',
        source: 'decision_model',
      },
      { isMarker: true, mappedSourceLabel: '角色卡' },
    ),
    mkDryRunEntry('xml_open_user', '<user>', 'pruned_xml_shell', 0, 6, '<user>', {
      functionalCategory: 'xml_shell',
      effectiveness: 'inert_shell',
      recommendedEnabled: false,
      reason: '空 XML 壳已剪枝。',
      source: 'heuristic',
    }),
    mkDryRunEntry('rp_hijack', '抢话', 'active', 42, 28, 'RP rule.', {
      functionalCategory: 'rp_only',
      effectiveness: 'recommend_disable',
      recommendedEnabled: false,
      reason: '纯 RP 规则建议关闭。',
      source: 'decision_model',
    }),
    mkDryRunEntry('detached_extra', 'G向开关', 'detached', 0, 16, '', undefined, {
      enabled: false,
      inPromptOrder: false,
    }),
  ],
  markerSources: [
    {
      marker: 'charDescription',
      label: '角色卡',
      hasData: true,
      charCount: 400,
      tokenCount: 280,
      preview: '林晚档案',
    },
    {
      marker: 'dialogueExamples',
      label: '对话示例',
      hasData: false,
      charCount: 0,
      tokenCount: 0,
      preview: '',
    },
  ],
  compiledMessages: [
    {
      role: 'system',
      tokens: 420,
      zone: 'static_prefix',
      sourceIdentifiers: ['jb_main', 'charDescription'],
      previewText: 'Framing.',
    },
  ],
  prunedXmlShellIds: ['xml_open_user'],
  unresolvedMacroVars: ['xbgetvar:NY-Sogon主程序.summary'],
});

const makeHeuristicMatrix = (): TavernRoleRoutingMatrix => ({
  cacheKey: 'cache-ny',
  presetId: 'preset-ny',
  presetSha256: SHA,
  writingRulesSha256: 'd'.repeat(64),
  closurePromptVersion: '1',
  rubricVersion: '1',
  compilerBackend: 'heuristic_fallback',
  compiledAt: '2026-12-25T12:01:00Z',
  relaxedAuditDimensions: [],
  monolithPromptIds: [],
  cells: TAVERN_ROLE_ORDER.map((role) => ({
    role,
    promptId: 'jb_main',
    category: 'collab_framing',
    action: role === 'prose_writer' ? 'overlay' : 'skip',
    conflictLevel: 'low',
    replacesSlots: [],
    conditionTags: [],
    source: 'heuristic',
    reason: 'heuristic:collab_framing_overlay',
  })),
});

describe('Wave T2: single 75/25 smart workbench, Dry-Run preview & Tab 2 button fix', () => {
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
      currentProject: { projectId: 'smart-t2', name: 'SmartT2', path: PROJECT_PATH } as never,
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

  it('renders unified 75/25 ST-order workbench, inline smart badges, confirms apply, and opens Dry-Run drawer', async () => {
    const preset = makePreset();
    const dryRun = makeDryRun();
    const mutateMock = vi.fn(async (req: { action: string; recommendations?: unknown[] }) => ({
      ok: true as const,
      appliedCount: req.recommendations?.length ?? 0,
      binding: createDefaultTavernBinding(),
    }));
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: { kind: string }) => {
          if (req.kind === 'preset_detail') return { kind: 'preset_detail', preset };
          if (req.kind === 'dry_run_preset') return { kind: 'dry_run_preset', dryRun };
          if (req.kind === 'routing_matrix')
            return { kind: 'routing_matrix', matrix: makeHeuristicMatrix() };
          return null;
        }),
        tavernMutateAsset: mutateMock,
        tavernSaveProjectBinding: vi.fn(async (req: { binding: unknown }) => ({
          ok: true,
          binding: req.binding,
        })),
      },
    });
    useTavernCompatStore.setState({
      moduleUnlocked: true,
      decisionModelAvailable: true,
      boundProjectPath: PROJECT_PATH,
      projectBinding: { ...createDefaultTavernBinding(), activePresetId: preset.id },
    });

    wrapUi(
      <TavernPresetOrderTab
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        activePresetId={preset.id}
        onActivePresetChange={vi.fn()}
      />,
    );

    expect(await screen.findByTestId('tavern-workbench-split')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-smart-adapt-sidebar')).toBeInTheDocument();
    expect(screen.queryByTestId('tavern-preset-grouped-list')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tavern-preset-view-grouped')).not.toBeInTheDocument();

    // Default 2A view hides format tags, auto-fill markers, empty items, and disabled extensions.
    await screen.findByTestId('tavern-preset-row-jb_main');
    expect(screen.queryByTestId('tavern-preset-row-xml_open_user')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tavern-preset-row-charDescription')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tavern-preset-row-detached_extra')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tavern-detached-pool')).not.toBeInTheDocument();
    expect(screen.getByTestId('tavern-hidden-noise-bar')).toBeInTheDocument();

    const extBanner = screen.getByTestId('tavern-extension-inspection-banner');
    expect(extBanner.textContent).toContain('配置选项盒');
    expect(extBanner.textContent).toContain('受影响依赖词条');

    expect(screen.getByTestId('tavern-smart-badge-jb_main').textContent).toContain('越狱/破限');
    expect(screen.getByTestId('tavern-preset-tokens-jb_main').textContent).toBe('140 tok');

    // Expand all reveals format tags, auto-fill markers, and the collapsible unused entries pool.
    fireEvent.click(screen.getByTestId('tavern-expand-all-noise-btn'));
    expect(await screen.findByTestId('tavern-preset-row-xml_open_user')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-preset-row-charDescription')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-detached-pool')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-smart-badge-xml_open_user-pruned').textContent).toContain(
      '空标签 · 自动跳过',
    );
    expect(screen.getByTestId('tavern-smart-badge-charDescription-marker').textContent).toContain(
      '已映射 · 角色卡',
    );
    expect(screen.getByTestId('tavern-preset-tokens-charDescription').textContent).toBe('280 tok');

    // Return to default noise-filtered view and verify selection + deduplicated <=2 badges.
    fireEvent.click(screen.getByTestId('tavern-return-effective-btn'));
    expect(screen.queryByTestId('tavern-preset-row-xml_open_user')).not.toBeInTheDocument();
    expect(screen.getByTestId('tavern-preset-row-jb_main')).toBeInTheDocument();

    // Selecting a marker in 'all' view never renders duplicate badges.
    fireEvent.click(screen.getByTestId('tavern-filter-all'));
    fireEvent.click(screen.getByTestId('tavern-preset-row-charDescription'));
    const detailBadges = screen.getByTestId('tavern-smart-detail-badges');
    expect(detailBadges.children.length).toBeLessThanOrEqual(2);
    expect(detailBadges.textContent).not.toContain('自动填充位自动填充位');
    expect(screen.queryByTestId('tavern-smart-selected-detail')?.textContent).not.toContain(
      '87ade5ee',
    );

    // Params & Advanced subview hosts sampling, macro vars, and inline custom prompt.
    fireEvent.click(screen.getByTestId('tavern-subview-params'));
    expect(await screen.findByTestId('tavern-preset-params-pane')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tavern-subview-entries'));

    fireEvent.click(screen.getByTestId('tavern-apply-recommendations-btn'));
    expect(mutateMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '确认应用' }));
    await waitFor(() =>
      expect(mutateMock).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'apply_smart_recommendations', presetId: preset.id }),
      ),
    );

    fireEvent.click(screen.getByTestId('tavern-open-dry-run-btn'));
    expect(await screen.findByTestId('tavern-dry-run-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-dry-run-pruned-xml').textContent).toContain('xml_open_user');
    expect(screen.getByTestId('tavern-dry-run-unresolved-macros').textContent).toContain(
      'xbgetvar:NY-Sogon主程序.summary',
    );
    expect(screen.getByTestId('tavern-dry-run-messages').textContent).toContain('静态前缀');
  });

  it('fixes Tab 2 notice button to trigger smart-compile when decisionModelAvailable=true', async () => {
    const preset = makePreset();
    const matrix = makeHeuristicMatrix();
    const compileMock = vi.fn(async () => ({
      ok: true as const,
      matrix: { ...matrix, compilerBackend: 'decision_model' as const },
      cached: false,
      recompiledCount: 1,
    }));
    const jumpMock = vi.fn();
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: { kind: string }) => {
          if (req.kind === 'preset_detail') return { kind: 'preset_detail', preset };
          if (req.kind === 'routing_matrix') return { kind: 'routing_matrix', matrix };
          return null;
        }),
        tavernCompileMatrix: compileMock,
      },
    });
    useTavernCompatStore.setState({
      moduleUnlocked: true,
      decisionModelAvailable: true,
      activeMatrix: matrix,
      boundProjectPath: PROJECT_PATH,
      projectBinding: { ...createDefaultTavernBinding(), activePresetId: preset.id },
    });

    wrapUi(
      <TavernRoutingMatrixTab
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        activePresetId={preset.id}
        onJumpToLocalModel={jumpMock}
      />,
    );

    const upgradeBtn = await screen.findByTestId('tavern-matrix-upgrade-decision-btn');
    expect(upgradeBtn.textContent).toContain('立即用本地判定模型智能编译');
    fireEvent.click(upgradeBtn);
    await waitFor(() =>
      expect(compileMock).toHaveBeenCalledWith(
        expect.objectContaining({
          presetId: preset.id,
          forceRecompile: true,
          preferHeuristicOnly: false,
        }),
      ),
    );
    expect(jumpMock).not.toHaveBeenCalled();
  });

  it('enforces 3A quiet-off invariants, folds st_system_slot, keeps pending_analysis quiet, and triggers single-entry analysis', async () => {
    const basePreset = makePreset();
    const preset: TavernPresetAsset = {
      ...basePreset,
      prompts: [
        ...basePreset.prompts,
        {
          identifier: 'nsfw',
          name: 'NSFW Prompt',
          role: 'system',
          system_prompt: true,
          content: 'Native.',
        },
        { identifier: 'anti_positivity', name: '▪防正能量', role: 'system', content: 'Grounded.' },
        { identifier: 'disabled_alarm', name: '已关闭旧词条', role: 'system', content: '{{user}}' },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'jb_main', enabled: true },
            { identifier: 'xml_open_user', enabled: true },
            { identifier: 'nsfw', enabled: false },
            { identifier: 'anti_positivity', enabled: false },
            { identifier: 'disabled_alarm', enabled: false },
          ],
        },
      ],
    };
    const dryRun: TavernDryRunPresetResult = {
      ...makeDryRun(),
      entries: [
        mkDryRunEntry('jb_main', 'Ny-Gemini越狱', 'active', 140, 24, 'Framing.', {
          functionalCategory: 'jailbreak_collab',
          effectiveness: 'effective',
          reason: '核心破限词条。',
          source: 'decision_model',
        }),
        mkDryRunEntry('xml_open_user', '<user>', 'pruned_xml_shell', 0, 6, '<user>', {
          functionalCategory: 'xml_shell',
          effectiveness: 'inert_shell',
          reason: 'Paired.',
          source: 'st_native',
        }),
        mkDryRunEntry(
          'nsfw',
          'NSFW Prompt',
          'disabled',
          0,
          15,
          'Native.',
          {
            functionalCategory: 'st_system_slot',
            effectiveness: 'st_native_slot',
            reason: 'ST native.',
            source: 'st_native',
          },
          { estimatedTokens: 24 },
        ),
        mkDryRunEntry(
          'anti_positivity',
          '▪防正能量',
          'disabled',
          0,
          18,
          'Grounded.',
          {
            functionalCategory: 'general_instruction',
            effectiveness: 'pending_analysis',
            reason: 'Pending.',
            source: 'heuristic',
          },
          { estimatedTokens: 24 },
        ),
        mkDryRunEntry(
          'disabled_alarm',
          '已关闭旧词条',
          'disabled',
          0,
          28,
          '{{user}}',
          {
            functionalCategory: 'rp_only',
            effectiveness: 'needs_novelize',
            recommendedEnabled: false,
            reason: 'Stale.',
            source: 'heuristic',
          },
          { estimatedTokens: 24 },
        ),
      ],
    };
    const matrix = makeHeuristicMatrix();
    const compileMock = vi.fn(async () => ({
      ok: true as const,
      matrix,
      cached: false,
      recompiledCount: 1,
    }));
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: { kind: string }) => {
          if (req.kind === 'preset_detail') return { kind: 'preset_detail', preset };
          if (req.kind === 'dry_run_preset') return { kind: 'dry_run_preset', dryRun };
          if (req.kind === 'routing_matrix') return { kind: 'routing_matrix', matrix };
          return null;
        }),
        tavernCompileMatrix: compileMock,
        tavernSaveProjectBinding: vi.fn(async (req: { binding: unknown }) => ({
          ok: true,
          binding: req.binding,
        })),
      },
    });
    useTavernCompatStore.setState({
      moduleUnlocked: true,
      decisionModelAvailable: true,
      boundProjectPath: PROJECT_PATH,
      projectBinding: { ...createDefaultTavernBinding(), activePresetId: preset.id },
    });

    wrapUi(
      <TavernPresetOrderTab
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        activePresetId={preset.id}
        onActivePresetChange={vi.fn()}
      />,
    );

    await screen.findByTestId('tavern-preset-row-anti_positivity');
    expect(screen.queryByTestId('tavern-preset-row-nsfw')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tavern-preset-row-xml_open_user')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tavern-smart-badge-anti_positivity')).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('tavern-smart-badge-disabled_alarm-novelize'),
    ).not.toBeInTheDocument();
    // 可配项 matches exact visible 'effective' rows (jb_main + anti_positivity + disabled_alarm = 3);
    // enabled inert_shell without recommendedEnabled: false never inflates 建议关闭.
    expect(screen.getByTestId('tavern-kpi-effective').textContent).toContain('3');
    expect(screen.getByTestId('tavern-kpi-disable').textContent).toContain('0');
    expect(screen.getByTestId('tavern-kpi-novelize').textContent).toContain('0');
    expect(screen.getByTestId('tavern-apply-recommendations-btn').textContent).toContain('（0）');
    // Params sub-view clears KPI active highlight.
    fireEvent.click(screen.getByTestId('tavern-subview-params'));
    expect(screen.getByTestId('tavern-kpi-effective').getAttribute('data-active')).toBeNull();
    fireEvent.click(screen.getByTestId('tavern-subview-entries'));

    fireEvent.click(screen.getByTestId('tavern-filter-attention'));
    expect(screen.queryByTestId('tavern-preset-row-disabled_alarm')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('tavern-filter-all'));
    expect(await screen.findByTestId('tavern-preset-row-nsfw')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-smart-badge-nsfw').className).toContain(
      'tavern-badge-neutral',
    );

    fireEvent.click(screen.getByTestId('tavern-preset-row-anti_positivity'));
    fireEvent.click(await screen.findByTestId('tavern-sidebar-analyze-single-btn'));
    await waitFor(() =>
      expect(compileMock).toHaveBeenCalledWith({
        presetId: preset.id,
        targetPromptId: 'anti_positivity',
        projectPath: PROJECT_PATH,
      }),
    );

    compileMock.mockClear();
    fireEvent.click(screen.getByRole('switch', { name: '▪防正能量' }));
    await waitFor(() =>
      expect(compileMock).toHaveBeenCalledWith({
        presetId: preset.id,
        targetPromptId: 'anti_positivity',
        projectPath: PROJECT_PATH,
      }),
    );
  });
});
