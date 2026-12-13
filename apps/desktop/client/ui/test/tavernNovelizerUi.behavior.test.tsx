import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  TavernNovelizePromptPreviewResult,
  TavernPresetAsset,
  TavernProjectBinding,
  TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  __resetTavernCompatStoreForTest,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  createDefaultTavernBinding,
  TAVERN_ROLE_ORDER,
} from '../src/features/tavern-compat/tavernCompatConstants';
import { TavernRoutingMatrixTab } from '../src/features/tavern-compat/TavernRoutingMatrixTab';
import { TavernNovelizePromptDrawer } from '../src/features/tavern-compat/TavernNovelizePromptDrawer';

const PROJECT_PATH = 'C:/books/novelizer-demo';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const wrapUi = (ui: React.ReactElement) =>
  render(
    <FluentProvider theme={webLightTheme}>
      <MotionProvider>{ui}</MotionProvider>
    </FluentProvider>,
  );

const makePreset = (): TavernPresetAsset => ({
  id: 'preset-nov',
  name: 'Mixed Preset',
  prompts: [
    {
      identifier: 'main',
      name: 'Main Mixed Rule',
      role: 'system',
      content: 'Keep voice razor-sharp.\nDo not speak for {{user}}.',
      injection_position: 0,
    },
  ],
  prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
  sampling: {},
  embeddedRegexScripts: [],
  embeddedScripts: [],
  sha256: SHA_A,
  importedAt: '2026-12-13T00:00:00Z',
  originalFilename: 'mixed.json',
});

const makeMatrix = (): TavernRoleRoutingMatrix => ({
  cacheKey: 'cache-nov',
  presetId: 'preset-nov',
  presetSha256: SHA_A,
  writingRulesSha256: SHA_B,
  closurePromptVersion: '1',
  rubricVersion: '1',
  compilerBackend: 'heuristic_fallback',
  compiledAt: '2026-12-13T00:01:00Z',
  cells: TAVERN_ROLE_ORDER.map((role) => ({
    role,
    promptId: 'main',
    category: 'mixed_monolith' as const,
    action: role === 'prose_writer' ? ('overlay' as const) : ('skip' as const),
    conflictLevel: role === 'prose_writer' ? ('high' as const) : ('none' as const),
    replacesSlots: [],
    conditionTags: [],
    source: 'heuristic' as const,
    reason: 'heuristic:monolith_applied_to_prose_writer_only',
  })),
  relaxedAuditDimensions: [],
  monolithPromptIds: ['main'],
});

const makePreview = (
  overrides?: Partial<TavernNovelizePromptPreviewResult>,
): TavernNovelizePromptPreviewResult => ({
  presetId: 'preset-nov',
  promptId: 'main',
  promptName: 'Main Mixed Rule',
  mode: 'closure_first',
  originalContent: 'Keep voice razor-sharp.\nDo not speak for {{user}}.',
  novelizedContent: 'Keep voice razor-sharp in third-person narrative.',
  localFallbackContent: 'Keep voice razor-sharp.',
  source: 'ai_novelized',
  segments: [
    {
      index: 0,
      bucket: 'explicit_safety_lift',
      preview: 'Frozen adult framing',
      frozenAnchorId: '[[CLOSURE_KEEP_BLOCK_1]]',
      stripped: false,
    },
    { index: 1, bucket: 'rp_only', preview: 'Do not speak for {{user}}.', stripped: true },
    { index: 2, bucket: 'rewrite_novel', preview: 'Keep voice sharp for turns.', stripped: false },
    { index: 3, bucket: 'keep_novel', preview: 'Maintain dramatic tension.', stripped: false },
  ],
  frozenAnchorCount: 1,
  strippedRpLines: ['Do not speak for {{user}}.'],
  splitterBackend: 'heuristic',
  decisionModelAvailable: false,
  rewriterBackend: 'mock-rewriter',
  fellBackToLocal: false,
  judgeVerdict: 'accepted',
  judgeAttempts: 1,
  judgeBackend: 'decision_model',
  judgeIssues: [],
  canRequestMoreRetries: false,
  recommendedStyleSovereignty: 'closure_sovereign',
  ...overrides,
});

describe('Wave 2C-UI: Routing Matrix Plan A, autoStripRpInNovel & Prompt Novelizer Diff Drawer', () => {
  let preset: TavernPresetAsset;
  let matrix: TavernRoleRoutingMatrix;
  let binding: TavernProjectBinding;
  let mockQuery: ReturnType<typeof vi.fn>;
  let mockMutate: ReturnType<typeof vi.fn>;
  let mockSaveBinding: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    preset = makePreset();
    matrix = makeMatrix();
    binding = { ...createDefaultTavernBinding(), activePresetId: preset.id };

    const overviewPreset = {
      id: preset.id,
      name: preset.name,
      sha256: preset.sha256,
      importedAt: preset.importedAt,
      itemCount: 1,
    };
    mockQuery = vi.fn(async (req: { kind: string }) => {
      if (req.kind === 'overview') {
        return {
          kind: 'overview',
          moduleUnlocked: true,
          decisionModelAvailable: false,
          presets: [overviewPreset],
          scripts: [],
          regexSets: [],
          binding,
        };
      }
      if (req.kind === 'preset_detail') return { kind: 'preset_detail', preset };
      if (req.kind === 'routing_matrix') return { kind: 'routing_matrix', matrix };
      return null;
    });
    mockMutate = vi.fn(async () => ({ ok: true as const, novelizePreview: makePreview() }));
    mockSaveBinding = vi.fn(async (req: { binding: TavernProjectBinding }) => {
      binding = req.binding;
      return { ok: true as const, binding: req.binding };
    });

    const compileMock = vi.fn(async () => ({
      ok: true as const,
      matrix,
      cached: false,
      recompiledCount: 1,
    }));
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: mockQuery,
        tavernMutateAsset: mockMutate,
        tavernSaveProjectBinding: mockSaveBinding,
        tavernCompileMatrix: compileMock,
        onTavernEvent: () => () => {},
      },
    });

    __resetTavernCompatStoreForTest();
    useToastStore.setState({ toasts: [] });
    useModalStackStore.setState({ entries: [] });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectOpenEpoch: 1,
      currentProject: { projectId: 'p-nov', name: 'Demo', path: PROJECT_PATH } as never,
    });
  });

  afterEach(() => {
    cleanup();
    __resetTavernCompatStoreForTest();
    useModalStackStore.setState({ entries: [] });
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.motion;
  });

  const renderMatrixTab = (isSandboxShowcase = false, onJumpToLocalModel = vi.fn()) => (
    <TavernRoutingMatrixTab
      projectPath={PROJECT_PATH}
      isSandboxShowcase={isSandboxShowcase}
      activePresetId={preset.id}
      onJumpToLocalModel={onJumpToLocalModel}
    />
  );

  it('shows Plan A guide banner when decisionModelAvailable=false without freezing buttons and persists autoStripRpInNovel', async () => {
    await useTavernCompatStore.getState().loadOverview(PROJECT_PATH);
    expect(useTavernCompatStore.getState().decisionModelAvailable).toBe(false);

    const onJump = vi.fn();
    wrapUi(renderMatrixTab(false, onJump));

    expect(await screen.findByTestId('tavern-matrix-row-main')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-decision-model-missing-notice')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-matrix-recompile-btn')).not.toBeDisabled();
    expect(screen.getByTestId('tavern-matrix-heuristic-btn')).not.toBeDisabled();
    expect(screen.getByTestId('tavern-novelize-prompt-main')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('tavern-decision-model-jump-btn'));
    expect(onJump).toHaveBeenCalledTimes(1);

    const stripSwitch = screen.getByTestId('tavern-auto-strip-rp-switch') as HTMLInputElement;
    expect(stripSwitch).toBeChecked();
    fireEvent.click(stripSwitch);
    await waitFor(() =>
      expect(mockSaveBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({ autoStripRpInNovel: false }),
            }),
          }),
        }),
      ),
    );
  });

  it('opens drawer, switches 3 modes, verifies stat/verdict badges, applies override without mutating preset, and reverts', async () => {
    useTavernCompatStore.setState({
      decisionModelAvailable: false,
      boundProjectPath: PROJECT_PATH,
      projectBinding: binding,
      activeMatrix: matrix,
    });
    wrapUi(renderMatrixTab(false));

    fireEvent.click(await screen.findByTestId('tavern-novelize-prompt-main'));
    expect(await screen.findByTestId('tavern-novelize-prompt-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-novelizer-minimal-principle-note')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('tavern-novelizer-mode-tavern_first'));
    fireEvent.click(screen.getByTestId('tavern-novelizer-mode-closure_first'));
    expect(screen.getByTestId('tavern-novelizer-mode-desc').textContent).toContain('Closure');

    fireEvent.click(screen.getByTestId('tavern-novelizer-run-ai-btn'));
    await waitFor(() =>
      expect(mockMutate).toHaveBeenCalledWith({
        action: 'preview_novelize_prompt',
        projectPath: PROJECT_PATH,
        presetId: preset.id,
        promptId: 'main',
        mode: 'closure_first',
        preferLocalOnly: false,
      }),
    );

    expect(await screen.findByTestId('tavern-novelizer-stat-frozen')).toHaveTextContent('1');
    expect(screen.getByTestId('tavern-novelizer-stat-rp')).toHaveTextContent('1');
    expect(screen.getByTestId('tavern-novelizer-stat-rewrite')).toHaveTextContent('1');
    expect(screen.getByTestId('tavern-novelizer-stat-kept')).toHaveTextContent('1');
    expect(screen.getByTestId('tavern-novelizer-splitter-badge')).toHaveTextContent('规则启发');
    expect(screen.getByTestId('tavern-novelizer-judge-badge')).toHaveTextContent('第 1 轮');

    fireEvent.click(screen.getByTestId('tavern-novelizer-run-local-btn'));
    await waitFor(() =>
      expect(mockMutate).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'preview_novelize_prompt', preferLocalOnly: true }),
      ),
    );

    expect(screen.getByTestId('tavern-novelizer-sync-sovereignty-checkbox')).toBeChecked();
    fireEvent.click(screen.getByTestId('tavern-novelizer-apply-btn'));
    await waitFor(() =>
      expect(mockSaveBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                styleSovereignty: 'closure_sovereign',
                promptContentOverrides: expect.objectContaining({
                  main: expect.objectContaining({
                    mode: 'closure_first',
                    content: 'Keep voice razor-sharp in third-person narrative.',
                  }),
                }),
              }),
            }),
          }),
        }),
      ),
    );
    expect(mockMutate).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'update_preset' }),
    );
    expect(await screen.findByTestId('tavern-prompt-override-badge-main')).toHaveTextContent(
      '原生优先',
    );

    fireEvent.click(screen.getByTestId('tavern-revert-override-main'));
    await waitFor(() =>
      expect(mockSaveBinding).toHaveBeenLastCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.not.objectContaining({ promptContentOverrides: expect.anything() }),
            }),
          }),
        }),
      ),
    );
  });

  const makeDrawerProps = (
    overrides: Partial<React.ComponentProps<typeof TavernNovelizePromptDrawer>> = {},
  ): React.ComponentProps<typeof TavernNovelizePromptDrawer> => ({
    open: true,
    projectPath: PROJECT_PATH,
    presetId: preset.id,
    prompt: preset.prompts[0]!,
    existingOverride: null,
    currentStyleSovereignty: 'tavern_auto_yield',
    decisionModelAvailable: true,
    isSandboxShowcase: false,
    onJumpToLocalModel: vi.fn(),
    onApplyOverride: vi.fn(async () => true),
    onRevertOverride: vi.fn(async () => true),
    onClose: vi.fn(),
    ...overrides,
  });

  it('handles rejected judge decision bar: retries 2 more with previousJudgeIssues, adopts local fallback, and loads rejected candidate', async () => {
    const rejected = makePreview({
      mode: 'deep_fusion',
      source: 'local_rp_strip',
      novelizedContent: 'Local lossless stripped text.',
      localFallbackContent: 'Local lossless stripped text.',
      lastRejectedCandidate: 'Slightly over-edited draft candidate.',
      fellBackToLocal: true,
      judgeVerdict: 'rejected_fallback_local',
      judgeAttempts: 2,
      judgeIssues: ['decision_style_drift:原中文详情', 'Custom reviewer note'],
      canRequestMoreRetries: true,
      recommendedStyleSovereignty: 'tavern_auto_yield',
    });
    mockMutate.mockResolvedValue({ ok: true as const, novelizePreview: rejected });
    useAppStore.setState({ resolvedLocale: 'en-US' });
    const onApply = vi.fn(async () => true);

    wrapUi(<TavernNovelizePromptDrawer {...makeDrawerProps({ onApplyOverride: onApply })} />);

    fireEvent.click(screen.getByTestId('tavern-novelizer-run-ai-btn'));
    const banner = await screen.findByTestId('tavern-novelizer-judge-decision-banner');
    expect(banner.textContent).not.toContain('原中文详情');
    expect(screen.getByTestId('tavern-novelizer-judge-issue-0').textContent).toContain(
      'style drift',
    );
    expect(screen.getByTestId('tavern-novelizer-judge-issue-1')).toHaveTextContent(
      'Custom reviewer note',
    );

    fireEvent.click(screen.getByTestId('tavern-novelizer-retry-2-btn'));
    await waitFor(() =>
      expect(mockMutate).toHaveBeenLastCalledWith({
        action: 'preview_novelize_prompt',
        projectPath: PROJECT_PATH,
        presetId: preset.id,
        promptId: 'main',
        mode: 'deep_fusion',
        preferLocalOnly: false,
        maxAttempts: 2,
        previousJudgeIssues: ['decision_style_drift:原中文详情', 'Custom reviewer note'],
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('tavern-novelizer-judge-badge')).toHaveTextContent('4'),
    );

    const draftBox = () =>
      screen.getByTestId('tavern-novelizer-draft-textarea') as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId('tavern-novelizer-load-rejected-btn'));
    expect(draftBox().value).toBe('Slightly over-edited draft candidate.');
    expect(screen.queryByTestId('tavern-novelizer-judge-decision-banner')).toBeNull();

    fireEvent.click(screen.getByTestId('tavern-novelizer-run-ai-btn'));
    await screen.findByTestId('tavern-novelizer-adopt-local-btn');
    fireEvent.click(screen.getByTestId('tavern-novelizer-adopt-local-btn'));
    expect(draftBox().value).toBe('Local lossless stripped text.');

    fireEvent.click(screen.getByTestId('tavern-novelizer-apply-btn'));
    await waitFor(() =>
      expect(onApply).toHaveBeenCalledWith(
        'main',
        expect.objectContaining({
          content: 'Local lossless stripped text.',
          source: 'local_rp_strip',
        }),
        undefined,
      ),
    );
  });

  it('enforces 00000 showcase sandbox read-only lock on switch, row revert, and drawer controls', () => {
    const existingOverride = {
      content: 'Existing override text',
      mode: 'deep_fusion' as const,
      source: 'local_rp_strip' as const,
      frozenAnchorCount: 1,
      strippedRpCount: 1,
      updatedAt: '2026-12-13T00:00:00Z',
    };
    useTavernCompatStore.setState({
      decisionModelAvailable: false,
      boundProjectPath: PROJECT_PATH,
      projectBinding: { ...binding, promptContentOverrides: { main: existingOverride } },
      activeMatrix: matrix,
    });

    wrapUi(
      <>
        {renderMatrixTab(true)}
        <TavernNovelizePromptDrawer
          {...makeDrawerProps({
            existingOverride,
            decisionModelAvailable: false,
            isSandboxShowcase: true,
          })}
        />
      </>,
    );

    for (const id of [
      'tavern-auto-strip-rp-switch',
      'tavern-revert-override-main',
      'tavern-novelizer-run-ai-btn',
      'tavern-novelizer-run-local-btn',
      'tavern-novelizer-draft-textarea',
      'tavern-novelizer-apply-btn',
      'tavern-novelizer-revert-btn',
    ]) {
      expect(screen.getByTestId(id)).toBeDisabled();
    }
    expect(screen.getByTestId('tavern-novelizer-sandbox-notice')).toBeInTheDocument();
    expect(mockSaveBinding).not.toHaveBeenCalled();
    expect(mockMutate).not.toHaveBeenCalled();
  });
});
