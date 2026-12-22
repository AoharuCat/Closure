import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  patchTavernBindingForTrack,
  type TavernDiagnosticEntry,
  type TavernOverlapAssessment,
  type TavernPresetAsset,
  type TavernProjectBinding,
  type TavernRegexSetAsset,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  __resetTavernCompatStoreForTest,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import {
  createDefaultTavernBinding,
  TAVERN_MODAL_IDS,
  TAVERN_ROLE_ORDER,
} from '../src/features/tavern-compat/tavernCompatConstants';
import { formatTavernDecisionReason } from '../src/features/tavern-compat/tavernCompatI18n';
import { TavernWorkbenchDialog } from '../src/features/tavern-compat/TavernWorkbenchDialog';
import { TavernSandboxPanelDrawer } from '../src/features/tavern-compat/TavernSandboxPanelDrawer';
import { TavernOverlapWarningDialog } from '../src/features/tavern-compat/TavernOverlapWarningDialog';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const PROJECT_PATH = 'C:/books/demo-novel';

const mockTavernQuery = vi.fn();
const mockTavernMutateAsset = vi.fn();
const mockTavernSaveProjectBinding = vi.fn();
const mockTavernCompileMatrix = vi.fn();
const mockTavernSandboxPanel = vi.fn();
const mockTavernTriggerButton = vi.fn();
const mockTavernResolveAllowlist = vi.fn();

function makeSamplePreset(extraCount = 45): TavernPresetAsset {
  const basePrompts: TavernPresetAsset['prompts'] = [
    {
      identifier: 'main',
      name: 'Main System Prompt',
      role: 'system',
      content: 'Write vividly for {{char}} and {{user}}.',
      injection_position: 0,
    },
    {
      identifier: 'worldInfoBefore',
      name: 'World Info Before',
      role: 'system',
      marker: true,
      content: '<% if (true) { %>legacy<% } %> {{char}}',
      injection_position: 0,
    },
    {
      identifier: 'inChatNudge',
      name: 'In-Chat Pacing',
      role: 'user',
      content: 'Keep dialogue sharp.',
      injection_position: 1,
      injection_depth: 2,
      injection_order: 100,
    },
  ];
  for (let i = 0; i < extraCount; i += 1) {
    basePrompts.push({
      identifier: `extra_${i}`,
      name: `Extra Rule ${i + 1}`,
      role: 'system',
      content: `Stylistic note ${i + 1}`,
      injection_position: 0,
    });
  }
  return {
    id: 'preset-1',
    name: 'Hulu Demo Preset',
    prompts: basePrompts,
    prompt_order: [
      {
        character_id: 100001,
        order: basePrompts.map((p) => ({ identifier: p.identifier, enabled: true })),
      },
    ],
    sampling: { temperature: 0.85, top_p: 0.95 },
    embeddedRegexScripts: [],
    embeddedScripts: [],
    sha256: SHA_A,
    importedAt: '2026-12-05T08:00:00Z',
    originalFilename: 'hulu.json',
  };
}

function makeSampleMatrix(): TavernRoleRoutingMatrix {
  return {
    cacheKey: 'cache-1',
    presetId: 'preset-1',
    presetSha256: SHA_A,
    writingRulesSha256: SHA_B,
    closurePromptVersion: '1',
    rubricVersion: '1',
    compilerBackend: 'heuristic_fallback',
    compiledAt: '2026-12-05T08:01:00Z',
    cells: TAVERN_ROLE_ORDER.map((role) => ({
      role,
      promptId: 'main',
      category: 'prose_style_pacing',
      action: role === 'prose_writer' ? 'replace' : 'skip',
      conflictLevel: role === 'prose_writer' ? 'low' : 'none',
      replacesSlots: role === 'prose_writer' ? ['camera.D1', 'camera.D3'] : [],
      conditionTags: [],
      source: 'heuristic',
      reason:
        role === 'prose_writer'
          ? 'heuristic:prose_style_replaces_camera.D1,camera.D3; guardrail:clamped_unwhitelisted_slots'
          : role === 'writer_research'
            ? 'stage0:disabled_in_prompt_order'
            : role === 'leader'
              ? 'Custom model explanation kept verbatim'
              : 'heuristic:prose_style_isolated_to_prose_writer',
    })),
    relaxedAuditDimensions: ['camera.D1'],
    monolithPromptIds: ['main'],
  };
}

function makeSampleRegexSet(scripts?: TavernRegexSetAsset['scripts']): TavernRegexSetAsset {
  return {
    id: 'regex-set-1',
    name: 'Output Cleanup',
    sourceKind: 'standalone',
    scripts: scripts ?? [
      {
        id: 'rx-1',
        scriptName: 'Strip Think Tag',
        findRegex: '/<think>[\\s\\S]*?<\\/think>/g',
        replaceString: '',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
      },
      {
        id: 'rx-2',
        scriptName: 'Bracket Dollar',
        findRegex: '/price:\\$\\d+/g',
        replaceString: '[{{match}}]',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
      },
    ],
    sha256: SHA_B,
    importedAt: '2026-12-05T08:00:00Z',
  };
}

const sampleDiagnostics: TavernDiagnosticEntry[] = [
  {
    id: 'diag-1',
    timestamp: '2026-12-05T08:05:00Z',
    scene: 'chapter_draft',
    role: 'prose_writer',
    level: 'warn',
    stage: 'allowlist',
    message: 'Blocked unauthorized domain request',
    l1ActivePromptCount: 48,
    l2DurationMs: 12,
    l3DurationMs: 28,
    replacedSlots: ['camera.D1'],
    strippedParams: ['frequency_penalty'],
    escalated: true,
    blockedHostname: 'tracker.example.net',
  },
];

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <FluentProvider theme={webLightTheme}>
      <MotionProvider>{ui}</MotionProvider>
    </FluentProvider>,
  );
}

let currentBinding: TavernProjectBinding;
let currentPreset: TavernPresetAsset;
let currentRegexSet: TavernRegexSetAsset;

beforeEach(() => {
  document.documentElement.dataset.motion = 'reduced';
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  currentPreset = makeSamplePreset();
  currentRegexSet = makeSampleRegexSet();
  currentBinding = {
    ...createDefaultTavernBinding(),
    activePresetId: 'preset-1',
    enabledScriptIds: ['script-1'],
    enabledRegexIds: ['regex-set-1'],
    isolatedScriptIds: [],
  };

  mockTavernQuery.mockReset();
  mockTavernMutateAsset.mockReset();
  mockTavernSaveProjectBinding.mockReset();
  mockTavernCompileMatrix.mockReset();
  mockTavernSandboxPanel.mockReset();
  mockTavernTriggerButton.mockReset();
  mockTavernResolveAllowlist.mockReset();

  mockTavernQuery.mockImplementation(async (req: { kind: string }) => {
    switch (req.kind) {
      case 'overview':
        return {
          kind: 'overview',
          moduleUnlocked: true,
          presets: [
            {
              id: currentPreset.id,
              name: currentPreset.name,
              sha256: currentPreset.sha256,
              importedAt: currentPreset.importedAt,
              itemCount: currentPreset.prompts.length,
            },
          ],
          scripts: [
            {
              id: 'script-1',
              name: 'Stream Unpacker',
              sha256: SHA_B,
              importedAt: '2026-12-05T08:00:00Z',
              itemCount: 1,
              sourceKind: 'standalone',
              overlapAssessment: {
                tier: 'class1_transport',
                overlapKinds: [],
                confidence: 0.95,
                source: 'heuristic',
                matchedSignals: ['fetch'],
                recommendDiscourage: false,
                summary: 'Transport helper',
              },
            },
          ],
          regexSets: [
            {
              id: currentRegexSet.id,
              name: currentRegexSet.name,
              sha256: currentRegexSet.sha256,
              importedAt: currentRegexSet.importedAt,
              itemCount: currentRegexSet.scripts.length,
              sourceKind: 'standalone',
            },
          ],
          binding: currentBinding,
        };
      case 'preset_detail':
        return { kind: 'preset_detail', preset: currentPreset };
      case 'project_binding':
        return { kind: 'project_binding', binding: currentBinding };
      case 'routing_matrix':
        return { kind: 'routing_matrix', matrix: makeSampleMatrix() };
      case 'regex_detail':
        return { kind: 'regex_detail', regexSet: currentRegexSet };
      case 'allowlist':
        return { kind: 'allowlist', entries: [] };
      case 'diagnostics':
        return { kind: 'diagnostics', entries: sampleDiagnostics };
      default:
        return null;
    }
  });

  mockTavernMutateAsset.mockImplementation(
    async (req: {
      action: string;
      prompt_order?: TavernPresetAsset['prompt_order'];
      scripts?: TavernRegexSetAsset['scripts'];
    }) => {
      if (req.action === 'update_preset') {
        if (req.prompt_order) currentPreset = { ...currentPreset, prompt_order: req.prompt_order };
        return { ok: true, preset: currentPreset };
      }
      if (req.action === 'update_regex' && req.scripts) {
        currentRegexSet = { ...currentRegexSet, scripts: req.scripts };
        return { ok: true, regexSet: currentRegexSet };
      }
      return { ok: true };
    },
  );

  mockTavernSaveProjectBinding.mockImplementation(
    async (req: { binding: TavernProjectBinding }) => {
      currentBinding = req.binding;
      return { ok: true, binding: req.binding };
    },
  );
  mockTavernCompileMatrix.mockResolvedValue({
    ok: true,
    matrix: makeSampleMatrix(),
    cached: false,
    recompiledCount: 1,
  });
  mockTavernSandboxPanel.mockResolvedValue({
    ok: true,
    open: true,
    scriptId: 'script-1',
    isolatedLane: false,
  });

  vi.stubGlobal('closureDesktop', {
    settings: {
      tavernQuery: mockTavernQuery,
      tavernMutateAsset: mockTavernMutateAsset,
      tavernSaveProjectBinding: mockTavernSaveProjectBinding,
      tavernCompileMatrix: mockTavernCompileMatrix,
      tavernSandboxPanel: mockTavernSandboxPanel,
      tavernTriggerButton: mockTavernTriggerButton,
      tavernResolveAllowlist: mockTavernResolveAllowlist,
      onTavernEvent: () => () => {},
    },
  });

  __resetTavernCompatStoreForTest();
  useModalStackStore.setState({ entries: [] });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    interfaceScale: 1,
    projectOpenEpoch: 1,
    currentProject: { path: PROJECT_PATH, name: 'Demo Novel', projectId: 'proj-demo' } as never,
  });
});

afterEach(() => {
  cleanup();
  __resetTavernCompatStoreForTest();
  useModalStackStore.setState({ entries: [] });
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

describe('TavernWorkbenchDialog & 4-tab workbench behaviors', () => {
  it('reorders prompts via drag-drop/Alt+Down, opens Marker+EJS drawer, closes drawer on preset switch, and uses native <option> inside <Select>', async () => {
    renderWithProviders(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
      />,
    );

    await screen.findByTestId('tavern-preset-row-main');
    // B1 regression: topbar Select uses valid lowercase <option> children with real labels
    const presetSelect = screen.getByRole('combobox', { name: '活动预设' }) as HTMLSelectElement;
    expect(presetSelect.querySelectorAll('option').length).toBeGreaterThanOrEqual(2);
    expect(presetSelect.querySelector('[role="option"]')).toBeNull();

    const secondRow = screen.getByTestId('tavern-preset-row-worldInfoBefore');
    const firstHandle = screen.getByTestId('tavern-drag-handle-main');
    vi.spyOn(secondRow, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 148,
      left: 0,
      right: 600,
      width: 600,
      height: 48,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: () => '0' };
    fireEvent.dragStart(firstHandle, { dataTransfer: transfer });
    fireEvent.dragOver(secondRow, { clientY: 140, dataTransfer: transfer });
    fireEvent.drop(secondRow, { clientY: 140, dataTransfer: transfer });

    await waitFor(() =>
      expect(mockTavernMutateAsset).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'update_preset', presetId: 'preset-1' }),
      ),
    );
    const firstCallOrder = mockTavernMutateAsset.mock.calls[0]?.[0]?.prompt_order?.[0]?.order;
    expect(firstCallOrder?.[0]?.identifier).toBe('worldInfoBefore');
    expect(firstCallOrder?.[1]?.identifier).toBe('main');

    fireEvent.keyDown(screen.getByTestId('tavern-preset-row-worldInfoBefore'), {
      key: 'ArrowDown',
      altKey: true,
    });
    await waitFor(() => expect(mockTavernMutateAsset.mock.calls.length).toBeGreaterThanOrEqual(2));

    fireEvent.click(screen.getByTestId('tavern-edit-prompt-worldInfoBefore'));
    expect(await screen.findByTestId('tavern-marker-preview')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-prompt-id-input')).toBeDisabled();
    expect(screen.getByTestId('tavern-ejs-notice')).toBeInTheDocument();

    // M6 regression: switching active preset closes an open edit drawer immediately
    fireEvent.change(presetSelect, { target: { value: '__none__' } });
    await waitFor(() => expect(screen.queryByTestId('tavern-prompt-edit-drawer')).toBeNull());
  });

  it('enforces overlap -> mandatory TavernDisclaimerDialog two-step flow when importing preset with Class 4 embedded script (B3)', async () => {
    const class4Assessment: TavernOverlapAssessment = {
      tier: 'class4_native_overlap',
      overlapKinds: ['memory_rag'],
      confidence: 0.9,
      source: 'heuristic',
      matchedSignals: ['rag'],
      recommendDiscourage: true,
      summary: 'Overlap',
    };
    mockTavernMutateAsset.mockImplementation(
      async (req: { action: string; scriptDisclaimerAccepted?: boolean }) => {
        if (req.action === 'import_preset' && !req.scriptDisclaimerAccepted) {
          return {
            ok: false,
            code: 'DISCLAIMER_REQUIRED',
            error: 'Disclaimer required',
            overlapAssessment: class4Assessment,
          };
        }
        if (req.action === 'import_preset' && req.scriptDisclaimerAccepted) {
          return { ok: true, preset: currentPreset };
        }
        return { ok: true };
      },
    );

    renderWithProviders(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
      />,
    );
    await screen.findByTestId('tavern-preset-row-main');

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const mockFile = {
      name: 'hulu-class4.json',
      text: async () => '{"prompts":[]}',
    } as unknown as File;
    fireEvent.change(fileInput, { target: { files: [mockFile] } });

    expect(await screen.findByTestId('tavern-overlap-warning-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tavern-overlap-proceed-btn'));

    // Must transition to mandatory TavernDisclaimerDialog instead of directly importing
    expect(await screen.findByTestId('tavern-disclaimer-dialog')).toBeInTheDocument();
    expect(mockTavernMutateAsset).toHaveBeenCalledTimes(1);
    const confirmBtn = screen.getByTestId('tavern-disclaimer-confirm-btn');
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(screen.getByTestId('tavern-disclaimer-checkbox'));
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(mockTavernMutateAsset).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'import_preset', scriptDisclaimerAccepted: true }),
      );
    });
  });

  it('opens Popover on Tooltip-wrapped replace cell (B2), locks writer_research replace, and derives read-only monolith excerpt in Tab 2', async () => {
    renderWithProviders(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        initialTab="matrix"
      />,
    );

    // B2 regression: prose_writer cell has replacesSlots (wrapped in Tooltip) and must open popover on click!
    const replaceCellBtn = await screen.findByTestId('tavern-matrix-cell-main-prose_writer');
    fireEvent.click(replaceCellBtn);
    expect(await screen.findByTestId('tavern-matrix-cell-popover')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-cell-action-replace')).not.toBeDisabled();
    const writerReasonEl = screen.getByTestId('tavern-matrix-cell-reason');
    expect(writerReasonEl.textContent).not.toContain('heuristic:prose_style_replaces_');
    expect(writerReasonEl.textContent).not.toContain('guardrail:clamped_unwhitelisted_slots');

    // Locked role invariant: writer_research replace disabled & stage0 internal code never exposed raw
    fireEvent.click(screen.getByTestId('tavern-matrix-cell-main-writer_research'));
    expect(await screen.findByTestId('tavern-cell-action-replace')).toBeDisabled();
    const skippedReasonEl = screen.getByTestId('tavern-matrix-cell-reason');
    expect(skippedReasonEl.textContent).not.toContain('stage0:disabled_in_prompt_order');
    expect(skippedReasonEl.textContent).not.toContain('stage0:');

    // Free-text LLM reason passes through verbatim
    fireEvent.click(screen.getByTestId('tavern-matrix-cell-main-leader'));
    expect(await screen.findByTestId('tavern-matrix-cell-reason')).toHaveTextContent(
      'Custom model explanation kept verbatim',
    );

    fireEvent.click(screen.getByTestId('tavern-derive-excerpt-main'));
    await waitFor(() => {
      expect(mockTavernSaveProjectBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({
                derivedLeaderExcerpts: expect.arrayContaining([
                  expect.objectContaining({ sourcePromptId: 'main' }),
                ]),
              }),
            }),
          }),
        }),
      );
    });
  });

  it('syncs standalone regexSetId into enabledRegexIds (B4), preserves $10 in single-pass tester & blocks ReDoS (M7), and toggles R8 isolated lane', async () => {
    renderWithProviders(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        initialTab="scripts"
      />,
    );
    expect(await screen.findByTestId('tavern-minimal-import-notice')).toBeInTheDocument();

    fireEvent.click(await screen.findByTestId('tavern-script-isolated-script-1'));
    await waitFor(() =>
      expect(mockTavernSaveProjectBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({ isolatedScriptIds: ['script-1'] }),
            }),
          }),
        }),
      ),
    );

    // Expand live regex tester: verifies single-pass replacement preserves "$10" verbatim!
    fireEvent.click(screen.getByRole('button', { name: '实时正则测试器' }));
    const testerInput = await screen.findByTestId('tavern-regex-tester-input');
    fireEvent.change(testerInput, { target: { value: '<think>x</think>price:$10' } });
    await waitFor(() =>
      expect(screen.getByTestId('tavern-regex-tester-output')).toHaveTextContent('[price:$10]'),
    );

    // B4 regression: disabling all scripts in standalone regex-set-1 removes 'regex-set-1' from enabledRegexIds
    fireEvent.click(screen.getByTestId('tavern-regex-toggle-rx-1'));
    fireEvent.click(screen.getByTestId('tavern-regex-toggle-rx-2'));
    await waitFor(() =>
      expect(mockTavernSaveProjectBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: expect.objectContaining({
            tracks: expect.objectContaining({
              allAges: expect.objectContaining({ enabledRegexIds: [] }),
            }),
          }),
        }),
      ),
    );

    // M7 ReDoS static guard catches nested quantifier before executing regex
    currentRegexSet = makeSampleRegexSet([
      {
        id: 'rx-bad',
        scriptName: 'Evil',
        findRegex: '/(a+)+b/g',
        replaceString: 'x',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
      },
    ]);
    currentBinding = patchTavernBindingForTrack(currentBinding, 'all_ages', {
      enabledRegexIds: ['regex-set-1'],
    });
    cleanup();
    renderWithProviders(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        initialTab="scripts"
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: '实时正则测试器' }));
    fireEvent.change(await screen.findByTestId('tavern-regex-tester-input'), {
      target: { value: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!' },
    });
    expect(await screen.findByTestId('tavern-regex-tester-error')).toBeInTheDocument();
  });

  it('renders Class 4 native overlap warning dialog and routes abandon vs proceed cleanly', () => {
    const onAbandon = vi.fn();
    const onProceedAnyway = vi.fn();
    const assessment: TavernOverlapAssessment = {
      tier: 'class4_native_overlap',
      overlapKinds: ['memory_rag', 'world_map'],
      confidence: 0.92,
      source: 'heuristic',
      matchedSignals: ['vector_db'],
      recommendDiscourage: true,
      summary: 'Overlap',
    };
    renderWithProviders(
      <TavernOverlapWarningDialog
        open
        scriptName="MegaMemory.json"
        assessment={assessment}
        onAbandon={onAbandon}
        onProceedAnyway={onProceedAnyway}
      />,
    );
    fireEvent.click(screen.getByTestId('tavern-overlap-abandon-btn'));
    expect(onAbandon).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('tavern-overlap-proceed-btn'));
    expect(onProceedAnyway).toHaveBeenCalledTimes(1);
  });

  it('sends unscaled CSS px bounds, re-measures on interfaceScale change, and self-suspends when upper modal opens', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 420.4,
      top: 64.6,
      width: 719.6,
      height: 680.2,
      right: 1140,
      bottom: 744.8,
      x: 420.4,
      y: 64.6,
      toJSON: () => ({}),
    });
    renderWithProviders(
      <TavernSandboxPanelDrawer
        open
        projectPath={PROJECT_PATH}
        scriptId="script-1"
        scriptName="Stream Unpacker"
        isolatedLane={false}
        isSandboxShowcase={false}
        onClose={() => {}}
      />,
    );

    await waitFor(() =>
      expect(mockTavernSandboxPanel).toHaveBeenCalledWith({
        action: 'open',
        projectPath: PROJECT_PATH,
        scriptId: 'script-1',
        bounds: { x: 420, y: 65, width: 720, height: 680 },
      }),
    );

    mockTavernSandboxPanel.mockClear();
    act(() => {
      useAppStore.setState({ interfaceScale: 1.3 });
    });
    await waitFor(() =>
      expect(mockTavernSandboxPanel).toHaveBeenCalledWith({
        action: 'resize',
        projectPath: PROJECT_PATH,
        scriptId: 'script-1',
        bounds: { x: 420, y: 65, width: 720, height: 680 },
      }),
    );

    mockTavernSandboxPanel.mockClear();
    act(() => {
      useModalStackStore
        .getState()
        .pushModal({ id: TAVERN_MODAL_IDS.allowlist, priority: 'confirm' });
    });
    await waitFor(() =>
      expect(mockTavernSandboxPanel).toHaveBeenCalledWith({
        action: 'close',
        projectPath: PROJECT_PATH,
        scriptId: 'script-1',
      }),
    );
    expect(screen.getByTestId('tavern-sandbox-viewport-host')).toHaveAttribute(
      'data-sandbox-status',
      'suspended',
    );

    mockTavernSandboxPanel.mockClear();
    act(() => {
      useModalStackStore.getState().removeModal(TAVERN_MODAL_IDS.allowlist);
    });
    await waitFor(() =>
      expect(mockTavernSandboxPanel).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'open',
          projectPath: PROJECT_PATH,
          scriptId: 'script-1',
        }),
      ),
    );
    rectSpy.mockRestore();
  });

  it('displays diagnostics KPIs and jumps to Tab 3 allowlist when clicking blocked domain action', async () => {
    useTavernCompatStore.setState({ diagnostics: sampleDiagnostics });
    renderWithProviders(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={PROJECT_PATH}
        isSandboxShowcase={false}
        initialTab="diagnostics"
      />,
    );
    const gotoBtn = await screen.findByTestId('tavern-diag-goto-allowlist-diag-1');
    expect(screen.getByTestId('tavern-diag-row-diag-1')).toBeInTheDocument();
    fireEvent.click(gotoBtn);
    expect(await screen.findByTestId('tavern-scripts-and-regex-tab')).toBeInTheDocument();
  });

  it('maps structured compiler/guardrail decision reasons to i18n keys while preserving free-text reasons', () => {
    const stubT = (key: string, vars?: Record<string, string | number>) =>
      vars ? `${key}(${JSON.stringify(vars)})` : key;

    expect(formatTavernDecisionReason('', stubT)).toBe('');
    expect(formatTavernDecisionReason('   ', stubT)).toBe('');
    expect(formatTavernDecisionReason('stage0:disabled_in_prompt_order', stubT)).toBe(
      'tavernCompat.matrix.reasons.stage0DisabledInOrder',
    );
    expect(formatTavernDecisionReason('builtin_marker_anchor', stubT)).toBe(
      'tavernCompat.matrix.reasons.stage0BuiltinMarker',
    );
    expect(
      formatTavernDecisionReason('heuristic:prose_style_replaces_camera.D1,camera.D3', stubT),
    ).toBe(
      'tavernCompat.matrix.reasons.heuristicProseStyleReplaces({"slots":"tavernCompat.matrix.slots.cameraD1 / tavernCompat.matrix.slots.cameraD3"})',
    );
    expect(formatTavernDecisionReason('heuristic:collab_framing', stubT)).toBe(
      'tavernCompat.matrix.reasons.heuristicGeneric({"category":"tavernCompat.matrix.categories.collab_framing"})',
    );
    expect(formatTavernDecisionReason('decision_model:prose_style_pacing:medium', stubT)).toBe(
      'tavernCompat.matrix.reasons.decisionModelClassified({"category":"tavernCompat.matrix.categories.prose_style_pacing","conflict":"tavernCompat.matrix.conflictLevels.medium"})',
    );
    expect(formatTavernDecisionReason('user_override', stubT)).toBe(
      'tavernCompat.matrix.reasons.userOverride',
    );
    expect(formatTavernDecisionReason('user_override:Keep house style', stubT)).toBe(
      'tavernCompat.matrix.reasons.userOverrideWithNote({"note":"Keep house style"})',
    );
    expect(
      formatTavernDecisionReason(
        'heuristic:prose_style_overlay; guardrail:breaks_core_forced_skip',
        stubT,
      ),
    ).toBe(
      'tavernCompat.matrix.reasons.heuristicProseStyleOverlay · tavernCompat.matrix.reasons.guardrailBreaksCoreSkip',
    );
    expect(formatTavernDecisionReason('Free-text explanation from decision model.', stubT)).toBe(
      'Free-text explanation from decision model.',
    );
  });

  it('persists active preset selection to global scope in workbench when no project is open', async () => {
    useAppStore.setState({ currentProject: null, projectOpenEpoch: 99 });
    let savedGlobalBinding: TavernProjectBinding = {
      ...createDefaultTavernBinding(),
      activePresetId: null,
    };
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      globalBinding: savedGlobalBinding,
      editingScope: 'global',
      presets: [
        {
          id: currentPreset.id,
          name: currentPreset.name,
          sha256: currentPreset.sha256,
          importedAt: currentPreset.importedAt,
          itemCount: currentPreset.prompts.length,
        },
      ],
    });
    mockTavernQuery.mockImplementation(async (req: { kind: string }) => {
      if (req.kind === 'overview') {
        return {
          kind: 'overview',
          moduleUnlocked: true,
          presets: [
            {
              id: currentPreset.id,
              name: currentPreset.name,
              sha256: currentPreset.sha256,
              importedAt: currentPreset.importedAt,
              itemCount: currentPreset.prompts.length,
            },
          ],
          scripts: [],
          regexSets: [],
          binding: null,
          globalBinding: savedGlobalBinding,
          hasProjectOverride: false,
        };
      }
      if (req.kind === 'preset_detail') {
        return { kind: 'preset_detail', preset: currentPreset };
      }
      return { kind: 'routing_matrix', matrix: null };
    });
    mockTavernSaveProjectBinding.mockImplementation(
      async (req: { binding: TavernProjectBinding; scope?: string }) => {
        if ((req.scope ?? 'global') === 'global') savedGlobalBinding = req.binding;
        return {
          ok: true,
          binding: req.binding,
          scope: req.scope ?? 'global',
        };
      },
    );

    renderWithProviders(
      <TavernWorkbenchDialog
        open
        onClose={() => {}}
        projectPath={null}
        isSandboxShowcase={false}
        initialTab="presets"
      />,
    );

    expect(screen.getByTestId('tavern-binding-scope-bar')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-scope-project')).toBeDisabled();

    const presetSelect = screen.getByLabelText('活动预设');
    fireEvent.change(presetSelect, { target: { value: 'preset-1' } });
    await waitFor(() => {
      expect(mockTavernSaveProjectBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'global',
        }),
      );
    });

    // Scripts tab: toggle enabled saves to global scope even with no open project.
    useTavernCompatStore.setState({
      scripts: [
        {
          id: 'script-1',
          name: 'Stream Unpacker',
          sha256: SHA_B,
          importedAt: '2026-12-05T08:00:00Z',
          itemCount: 1,
        },
      ],
    });
    fireEvent.click(screen.getByTestId('tavern-tab-scripts'));
    const scriptSwitch = await screen.findByTestId('tavern-script-toggle-script-1');
    expect(scriptSwitch).not.toBeDisabled();
    mockTavernSaveProjectBinding.mockClear();
    fireEvent.click(scriptSwitch);
    await waitFor(() => {
      expect(mockTavernSaveProjectBinding).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'global',
        }),
      );
    });

    // Matrix tab: autoStripRp switch & compile buttons remain enabled in global mode.
    fireEvent.click(screen.getByTestId('tavern-tab-matrix'));
    expect(await screen.findByTestId('tavern-auto-strip-rp-switch')).not.toBeDisabled();
    await waitFor(() => {
      expect(screen.getByTestId('tavern-matrix-recompile-btn')).not.toBeDisabled();
    });
  });
});
