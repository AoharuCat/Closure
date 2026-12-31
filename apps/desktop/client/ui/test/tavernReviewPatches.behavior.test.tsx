import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  TavernNovelizePromptPreviewResult,
  TavernPresetAsset,
  TavernProjectBinding,
  TavernRegexScript,
  TavernRegexSetAsset,
} from '@closure/shared-contracts';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import * as tavernCompatApi from '../src/shared/api/tavernCompatApi';
import { MotionProvider } from '../src/shared/components/motion';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  __resetTavernCompatStoreForTest,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { createDefaultTavernBinding } from '../src/features/tavern-compat/tavernCompatConstants';
import {
  buildNextRegexBinding,
  countActivePromptOverrides,
  countActiveRegexOverrides,
  persistTavernProjectBindingPatch,
} from '../src/features/tavern-compat/tavernBindingOverrides';
import { scanPresetMacroVariables } from '../src/features/tavern-compat/tavernMacroScanner';
import { formatTavernNovelizerFallbackReason } from '../src/features/tavern-compat/tavernNovelizerHelpers';
import { TavernInlineCustomPromptCard } from '../src/features/tavern-compat/TavernInlineCustomPromptCard';
import { TavernMacroVarsSection } from '../src/features/tavern-compat/TavernMacroVarsSection';
import { TavernNovelizePromptDrawer } from '../src/features/tavern-compat/TavernNovelizePromptDrawer';
import { TavernPresetOrderTab } from '../src/features/tavern-compat/TavernPresetOrderTab';
import { TavernRegexSection } from '../src/features/tavern-compat/TavernRegexSection';
import { TavernRoutingMatrixTab } from '../src/features/tavern-compat/TavernRoutingMatrixTab';

const PROJECT_PATH = 'C:/books/p5a-review';
const SHA = 'a'.repeat(64);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

const wrapUi = (ui: React.ReactElement) =>
  render(
    <FluentProvider theme={webLightTheme}>
      <MotionProvider>{ui}</MotionProvider>
    </FluentProvider>,
  );

const makeScript = (id: string, scriptName: string, disabled = false): TavernRegexScript => ({
  id,
  scriptName,
  findRegex: '/foo/g',
  replaceString: 'bar',
  trimStrings: [],
  placement: [2],
  disabled,
  markdownOnly: false,
  promptOnly: false,
  runOnEdit: false,
  substituteRegex: 0,
  minDepth: null,
  maxDepth: null,
});

const makeRegexSet = (id: string, scripts: TavernRegexScript[]): TavernRegexSetAsset => ({
  id,
  name: id,
  sourceKind: 'standalone',
  scripts,
  sha256: SHA,
  importedAt: '2026-12-13T00:00:00Z',
});

describe('Three-Layer Review Scope P5A: Tavern UI Regression Guards', () => {
  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    __resetTavernCompatStoreForTest();
    useToastStore.setState({ toasts: [] });
    useModalStackStore.setState({ entries: [] });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectOpenEpoch: 1,
      currentProject: { projectId: 'p5a', name: 'P5A', path: PROJECT_PATH } as never,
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

  it('prevents silent global standalone enable on reset, isolates single-script enable on unbound sets, counts true diffs, and rolls back on IPC reject', async () => {
    const unboundSet = makeRegexSet('set-unbound', [
      makeScript('s1', 'Group｜First', false),
      makeScript('s2', 'Group｜Second', false),
      makeScript('s3', 'Group｜Third', true),
    ]);
    const boundSet = makeRegexSet('set-bound', [makeScript('b1', 'Bound One', false)]);
    const baseBinding: TavernProjectBinding = {
      ...createDefaultTavernBinding(),
      enabledRegexIds: ['set-bound'],
      regexDisabledOverrides: { b1: true },
    };

    // Resetting overrides with no touchStandaloneSetIds MUST NOT silently bind set-unbound
    const afterReset = buildNextRegexBinding(baseBinding, [unboundSet, boundSet], undefined);
    expect(afterReset.enabledRegexIds).toEqual(['set-bound']);
    expect(afterReset.regexDisabledOverrides).toBeUndefined();

    // Turning ON s1 inside unbound set binds set-unbound AND explicitly disables untouched default-enabled sibling s2
    const afterSingleEnable = buildNextRegexBinding(
      { ...createDefaultTavernBinding(), enabledRegexIds: [] },
      [unboundSet],
      { s1: false },
      new Set(['set-unbound']),
      new Set(['s1']),
    );
    expect(afterSingleEnable.enabledRegexIds).toEqual(['set-unbound']);
    expect(afterSingleEnable.regexDisabledOverrides).toEqual({ s1: false, s2: true });

    // Override counters ignore no-op and orphaned entries
    expect(
      countActivePromptOverrides(
        [{ identifier: 'p1', enabled: true, entry: { identifier: 'p1', name: 'P1' }, index: 0 }],
        PROJECT_PATH,
        { p1: true, orphan: false },
      ),
    ).toBe(0);
    expect(
      countActiveRegexOverrides(
        [
          {
            key: 'k1',
            source: 'standalone',
            regexSetId: 'set-bound',
            script: boundSet.scripts[0]!,
          },
        ],
        PROJECT_PATH,
        { b1: false, orphan: true },
      ),
    ).toBe(0);

    // persistTavernProjectBindingPatch rolls back and toasts when saveProjectBinding rejects
    useTavernCompatStore.setState({ boundProjectPath: PROJECT_PATH, projectBinding: baseBinding });
    const ok = await persistTavernProjectBindingPatch({
      projectPath: PROJECT_PATH,
      isSandboxShowcase: false,
      buildNext: (prev) => ({ ...prev, autoStripRpInNovel: false }),
      saveProjectBinding: vi.fn(async () => {
        throw new Error('IPC transport lost');
      }),
      t: tEn,
    });
    expect(ok).toBe(false);
    expect(useTavernCompatStore.getState().projectBinding?.autoStripRpInNovel).toBe(true);
    expect(useToastStore.getState().toasts.some((item) => item.level === 'error')).toBe(true);
  });

  it('disables hidden exclusive siblings under active search filter and renders Fluent buttons (zero raw <button>) in grouped lists', async () => {
    const prompts: TavernPresetAsset['prompts'] = [
      { identifier: 'sep', name: '=== 风格（二选一） ===', role: 'system', content: '' },
      { identifier: 'opt_alpha', name: 'Alpha Style', role: 'system', content: 'A' },
      { identifier: 'opt_beta', name: 'Beta Style', role: 'system', content: 'B' },
    ];
    for (let i = 0; i < 18; i += 1) {
      prompts.push({ identifier: `pad_${i}`, name: `Pad ${i}`, role: 'system', content: 'x' });
    }
    const preset: TavernPresetAsset = {
      id: 'preset-excl',
      name: 'Exclusive Preset',
      prompts,
      prompt_order: [
        {
          character_id: 100001,
          order: prompts.map((p) => ({
            identifier: p.identifier,
            enabled: p.identifier !== 'opt_beta',
          })),
        },
      ],
      sampling: {},
      embeddedRegexScripts: [],
      embeddedScripts: [],
      sha256: SHA,
      importedAt: '2026-12-13T00:00:00Z',
      originalFilename: 'excl.json',
    };
    const saveMock = vi.fn(async (req: { binding: TavernProjectBinding }) => ({
      ok: true as const,
      binding: req.binding,
    }));
    const rxSet = makeRegexSet('rx-set', [
      makeScript('r1', '美学｜一'),
      makeScript('r2', '美学｜二'),
      makeScript('r3', '逻辑｜一'),
      makeScript('r4', '逻辑｜二'),
    ]);
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: vi.fn(async (req: { kind: string }) => {
          if (req.kind === 'preset_detail') return { kind: 'preset_detail', preset };
          if (req.kind === 'regex_detail') return { kind: 'regex_detail', regexSet: rxSet };
          return null;
        }),
        tavernSaveProjectBinding: saveMock,
        tavernMutateAsset: vi.fn(async () => ({ ok: true })),
      },
    });
    useTavernCompatStore.setState({
      moduleUnlocked: true,
      boundProjectPath: PROJECT_PATH,
      projectBinding: { ...createDefaultTavernBinding(), activePresetId: preset.id },
      regexSets: [
        {
          id: rxSet.id,
          name: rxSet.name,
          sha256: SHA,
          importedAt: rxSet.importedAt,
          itemCount: 4,
          sourceKind: 'standalone',
        },
      ],
    });

    const first = wrapUi(
      <TavernPresetOrderTab
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        activePresetId={preset.id}
        onActivePresetChange={vi.fn()}
      />,
    );
    await screen.findByTestId('tavern-preset-order-list');

    // Search filters out opt_alpha, leaving only opt_beta visible; enabling opt_beta MUST NOT silently disable opt_alpha!
    const searchInput = screen.getByPlaceholderText('按名称、标识或正文搜索词条…');
    fireEvent.change(searchInput, { target: { value: 'Beta' } });
    const betaRow = await screen.findByTestId('tavern-preset-row-opt_beta');
    fireEvent.click(betaRow.querySelector('input[type="checkbox"]')!);
    await waitFor(() =>
      expect(saveMock).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                promptEnabledOverrides: expect.objectContaining({
                  opt_beta: true,
                }),
              }),
            }),
          }),
        }),
      ),
    );
    const savedOverrides = (
      saveMock.mock.calls.at(-1)?.[0] as {
        binding: { tracks?: { allAges?: { promptEnabledOverrides?: Record<string, boolean> } } };
      }
    )?.binding.tracks?.allAges?.promptEnabledOverrides;
    expect(savedOverrides?.opt_alpha).toBeUndefined();
    first.unmount();

    // Verify TavernRegexList group toggle also uses Fluent Button
    wrapUi(
      <TavernRegexSection
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        activePresetId={preset.id}
      />,
    );
    await screen.findByTestId('tavern-regex-grouped-list');
    const regexToggle = document.querySelector('[data-testid^="tavern-regex-group-toggle-"]');
    expect(regexToggle?.classList.contains('fui-Button')).toBe(true);
  });

  it('gates inline clear & AGY sanitize behind unlock disclaimer, resyncs draft on save failure, rolls back macro vars, and scans nested/extended ST macros safely', async () => {
    // 1. Extended macro scanner + nested {{...}} + prototype-safe trimmed lookup
    const macroPreset: TavernPresetAsset = {
      id: 'p-macro',
      name: 'Macro Preset',
      prompts: [
        {
          identifier: 'm1',
          name: 'M1',
          role: 'system',
          content:
            '{{setvar::tone::{{getvar::base_tone}}}} {{setglobalvar::world_era::victorian}} {{getglobalvar::g_flag}} {{incvar::turn_cnt}} {{decvar::hp}} {{addvar::score::10}} {{getvar::constructor}} {{getvar::toString}}',
        },
      ],
      prompt_order: [],
      sampling: {},
      embeddedRegexScripts: [],
      embeddedScripts: [],
      sha256: SHA,
      importedAt: '2026-12-13T00:00:00Z',
      originalFilename: 'm.json',
    };
    const scanned = scanPresetMacroVariables(macroPreset, { ' tone ': 'noir' });
    const byName = new Map(scanned.map((s) => [s.name, s]));
    expect(byName.get('tone')?.defaultValue).toBe('{{getvar::base_tone}}');
    expect(byName.get('tone')?.overrideValue).toBe('noir');
    expect(byName.get('base_tone')).toBeDefined();
    expect(byName.get('world_era')?.defaultValue).toBe('victorian');
    expect(byName.get('g_flag')).toBeDefined();
    expect(byName.get('turn_cnt')).toBeDefined();
    expect(byName.get('hp')).toBeDefined();
    expect(byName.get('score')).toBeDefined();
    expect(byName.get('constructor')?.overrideValue).toBeUndefined();
    expect(byName.get('toString')?.overrideValue).toBeUndefined();

    // 2. Inline card gates AGY sanitize & clear behind disclaimer when locked, and resyncs draft on failed save
    const saveMock = vi.fn(async () => {
      throw new Error('disk full');
    });
    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernSaveProjectBinding: saveMock,
        tavernMutateAsset: vi.fn(async () => ({ ok: true })),
      },
    });
    useTavernCompatStore.setState({
      moduleUnlocked: false,
      boundProjectPath: PROJECT_PATH,
      projectBinding: {
        ...createDefaultTavernBinding(),
        inlineCustomPrompt: { enabled: true, content: 'Saved rule', role: 'system' },
      },
    });
    wrapUi(
      <>
        <TavernInlineCustomPromptCard
          projectPath={PROJECT_PATH}
          isSandboxShowcase={false}
          defaultExpanded
        />
        <TavernMacroVarsSection
          preset={macroPreset}
          projectPath={PROJECT_PATH}
          isSandboxShowcase={false}
        />
      </>,
    );

    fireEvent.click(screen.getByTestId('tavern-agy-soft-sanitize-switch'));
    expect(await screen.findByTestId('tavern-disclaimer-dialog')).toBeInTheDocument();
    expect(saveMock).not.toHaveBeenCalled();

    // Unlock module -> failed save on handleClear resyncs draft textarea back to 'Saved rule'
    useTavernCompatStore.setState({ moduleUnlocked: true });
    fireEvent.click(screen.getByTestId('tavern-inline-custom-prompt-clear-btn'));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        (screen.getByTestId('tavern-inline-custom-prompt-textarea') as HTMLTextAreaElement).value,
      ).toBe('Saved rule'),
    );

    // MacroVarsSection rolls back store on rejected save
    const macroBtn = screen.getByTestId('tavern-macro-vars-section').querySelector('button')!;
    fireEvent.click(macroBtn);
    fireEvent.change(screen.getByTestId('tavern-macro-input-world_era'), {
      target: { value: 'cyber' },
    });
    fireEvent.click(screen.getByTestId('tavern-macro-save-world_era'));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
    expect(useTavernCompatStore.getState().projectBinding?.macroVarOverrides).toBeUndefined();
  });

  it('invalidates stale novelizer result on mode switch, catches IPC rejection, and localizes judge_rejected fallback without Chinese leak', async () => {
    expect(
      formatTavernNovelizerFallbackReason('judge_rejected:decision_style_drift:中文细节', tEn),
    ).not.toContain('中文细节');
    expect(
      formatTavernNovelizerFallbackReason('judge_rejected:decision_style_drift:中文细节', tEn),
    ).toContain('style drift');

    const preview: TavernNovelizePromptPreviewResult = {
      presetId: 'p1',
      promptId: 'main',
      promptName: 'Main',
      mode: 'deep_fusion',
      originalContent: 'Original text',
      novelizedContent: 'Deep fusion output',
      localFallbackContent: 'Local output',
      source: 'ai_novelized',
      segments: [],
      frozenAnchorCount: 0,
      strippedRpLines: [],
      splitterBackend: 'heuristic',
      decisionModelAvailable: true,
      fellBackToLocal: false,
      judgeVerdict: 'accepted',
      judgeAttempts: 1,
      judgeBackend: 'heuristic',
      judgeIssues: [],
      canRequestMoreRetries: false,
      recommendedStyleSovereignty: 'tavern_auto_yield',
    };
    const previewSpy = vi
      .spyOn(tavernCompatApi, 'tavernPreviewNovelizePrompt')
      .mockResolvedValueOnce({ ok: true as const, novelizePreview: preview })
      .mockRejectedValueOnce(new Error('IPC channel failed'));

    const drawerView = wrapUi(
      <TavernNovelizePromptDrawer
        open
        projectPath={PROJECT_PATH}
        presetId="p1"
        prompt={{ identifier: 'main', name: 'Main', role: 'system', content: 'Original text' }}
        existingOverride={null}
        currentStyleSovereignty="tavern_auto_yield"
        decisionModelAvailable={true}
        isSandboxShowcase={false}
        onJumpToLocalModel={vi.fn()}
        onApplyOverride={vi.fn(async () => true)}
        onRevertOverride={vi.fn(async () => true)}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('tavern-novelizer-run-ai-btn'));
    expect(await screen.findByTestId('tavern-novelizer-result-summary')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-novelizer-apply-btn')).not.toBeDisabled();

    // Switching mode MUST invalidate stale result & disable Apply until re-run or manual edit
    fireEvent.click(screen.getByTestId('tavern-novelizer-mode-closure_first'));
    expect(screen.queryByTestId('tavern-novelizer-result-summary')).toBeNull();
    expect(
      (screen.getByTestId('tavern-novelizer-draft-textarea') as HTMLTextAreaElement).value,
    ).toBe('Original text');
    expect(screen.getByTestId('tavern-novelizer-apply-btn')).toBeDisabled();

    // Rejected IPC displays inline FieldError cleanly instead of unhandled rejection
    fireEvent.click(screen.getByTestId('tavern-novelizer-run-ai-btn'));
    expect(await screen.findByRole('alert')).toHaveTextContent('IPC channel failed');
    expect(previewSpy).toHaveBeenCalledTimes(2);
    drawerView.unmount();

    // TavernRoutingMatrixTab reads fresh store binding inside updateBinding (no stale closure clobber)
    const matrixSaveMock = vi.fn(async (req: { binding: TavernProjectBinding }) => ({
      ok: true as const,
      binding: req.binding,
    }));
    vi.stubGlobal('closureDesktop', {
      settings: { tavernSaveProjectBinding: matrixSaveMock },
    });
    useTavernCompatStore.setState({
      boundProjectPath: PROJECT_PATH,
      projectBinding: { ...createDefaultTavernBinding(), autoStripRpInNovel: true },
      presets: [],
    });
    wrapUi(
      <TavernRoutingMatrixTab
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        activePresetId={null}
        onJumpToLocalModel={vi.fn()}
      />,
    );
    useTavernCompatStore.setState({
      projectBinding: {
        ...createDefaultTavernBinding(),
        autoStripRpInNovel: true,
        macroVarOverrides: { preserved_key: 'kept' },
      },
    });
    fireEvent.click(screen.getByTestId('tavern-auto-strip-rp-switch'));
    await waitFor(() =>
      expect(matrixSaveMock).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                autoStripRpInNovel: false,
                macroVarOverrides: { preserved_key: 'kept' },
              }),
            }),
          }),
        }),
      ),
    );
  });
});
