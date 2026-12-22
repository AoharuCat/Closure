import { createHash } from 'node:crypto';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  type ModelConfig,
  type TavernCompatPushEvent,
  type TavernProjectBinding,
  type TavernQueryRequest,
  type TavernQueryResult,
} from '@closure/shared-contracts';
import { RolesEnhancedGenerationGroup } from '../src/features/model-settings/RolesEnhancedGenerationGroup';
import { evaluateEnhancedReadiness } from '../src/features/model-settings/rolesModel';
import { TavernAllowlistApprovalDialog } from '../src/features/tavern-compat/TavernAllowlistApprovalDialog';
import { TavernEnhancedModeSlot } from '../src/features/tavern-compat/TavernEnhancedModeSlot';
import { TavernScriptButtonsMenu } from '../src/features/tavern-compat/TavernScriptButtonsMenu';
import { useTavernCompatEventBridge } from '../src/features/tavern-compat/useTavernCompatEventBridge';
import { createDefaultTavernBinding } from '../src/features/tavern-compat/tavernCompatConstants';
import { deriveEnhancedModeCapsuleState } from '../src/shared/components/enhanced/enhancedGoalState';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import {
  __resetTavernCompatStoreForTest,
  deriveTavernProjectIdFromPath,
  matchesTavernEventProjectId,
  useTavernCompatStore,
} from '../src/shared/store/tavernCompatStore';
import { useToastStore } from '../src/shared/store/toastStore';
import * as shells from '../src/shared/components/shells';

const workbenchRenderSpy = vi.fn();

vi.mock('../src/features/tavern-compat/TavernWorkbenchDialog', () => ({
  TavernWorkbenchDialog: (props: { open: boolean; projectPath: string | null }) => {
    workbenchRenderSpy(props);
    return props.open ? (
      <div data-testid="mock-tavern-workbench">workbench:{props.projectPath}</div>
    ) : null;
  },
}));

const tZh = (key: string, vars?: Record<string, string | number>): string =>
  translate('zh-CN', key, vars);

function makeBaseModelConfig(overrides?: Partial<ModelConfig>): ModelConfig {
  return {
    keys: [],
    defaultModel: null,
    taskModels: {},
    enhancedGeneration: structuredClone(DEFAULT_ENHANCED_GENERATION_CONFIG),
    ...overrides,
  } as unknown as ModelConfig;
}

function makeProject(
  id: string,
  path: string,
  extra?: Partial<{ isSandboxShowcase: boolean; projectContentMode: string }>,
) {
  return {
    projectId: id,
    name: `Book ${id}`,
    path,
    createdAt: '2026-12-05T00:00:00Z',
    updatedAt: '2026-12-05T00:00:00Z',
    ...extra,
  } as NonNullable<ReturnType<typeof useAppStore.getState>['currentProject']>;
}

describe('tavern-compat shell UI & anti-cross-project-bleed store', () => {
  let eventHandler: ((event: TavernCompatPushEvent) => void) | null = null;
  let tavernQueryMock: ReturnType<typeof vi.fn>;
  let tavernMutateAssetMock: ReturnType<typeof vi.fn>;
  let tavernSaveProjectBindingMock: ReturnType<typeof vi.fn>;
  let tavernTriggerButtonMock: ReturnType<typeof vi.fn>;
  let tavernResolveAllowlistMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    eventHandler = null;
    workbenchRenderSpy.mockClear();
    __resetTavernCompatStoreForTest();
    useToastStore.setState({ toasts: [] });
    document.documentElement.dataset.motion = 'reduced';

    let unlocked = false;

    tavernQueryMock = vi.fn(async (req: TavernQueryRequest): Promise<TavernQueryResult> => {
      if (req.kind === 'overview') {
        return {
          kind: 'overview',
          moduleUnlocked: unlocked,
          presets: [],
          scripts: [],
          regexSets: [],
          binding: createDefaultTavernBinding(),
        };
      }
      if (req.kind === 'project_binding') {
        return { kind: 'project_binding', binding: createDefaultTavernBinding() };
      }
      if (req.kind === 'script_buttons') {
        return { kind: 'script_buttons', groups: [] };
      }
      return { kind: 'diagnostics', entries: [] };
    });

    tavernMutateAssetMock = vi.fn(async () => {
      unlocked = true;
      return {
        ok: true as const,
        receipt: {
          scope: 'module_unlock' as const,
          targetId: 'tavern-compat-module',
          disclaimerVersion: '2026-12-v1',
          acceptedAt: '2026-12-05T08:00:00Z',
        },
      };
    });

    tavernSaveProjectBindingMock = vi.fn(async (req: { binding: TavernProjectBinding }) => ({
      ok: true as const,
      binding: req.binding,
    }));

    tavernTriggerButtonMock = vi.fn(async (req: { scriptId: string; buttonName: string }) => ({
      ok: true as const,
      triggered: true,
      scriptId: req.scriptId,
      buttonName: req.buttonName,
    }));

    tavernResolveAllowlistMock = vi.fn(async () => ({
      ok: true as const,
      entries: [],
    }));

    vi.stubGlobal('closureDesktop', {
      settings: {
        tavernQuery: tavernQueryMock,
        tavernMutateAsset: tavernMutateAssetMock,
        tavernSaveProjectBinding: tavernSaveProjectBindingMock,
        tavernTriggerButton: tavernTriggerButtonMock,
        tavernResolveAllowlist: tavernResolveAllowlistMock,
        onTavernEvent: vi.fn((cb: (event: TavernCompatPushEvent) => void) => {
          eventHandler = cb;
          return () => {
            if (eventHandler === cb) eventHandler = null;
          };
        }),
      },
      fs: {
        readFile: vi.fn(async () => null),
      },
    });

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: makeProject('proj-a', '/books/book-a'),
      projectOpenEpoch: 1,
      modelConfig: makeBaseModelConfig(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    __resetTavernCompatStoreForTest();
    delete document.documentElement.dataset.motion;
  });

  it('drops stale project binding responses across project switch while keeping global library cache', async () => {
    let resolveBookA!: (res: TavernQueryResult) => void;
    const bookABinding: TavernProjectBinding = {
      ...createDefaultTavernBinding(),
      enabledTracks: { allAges: false, r18: true },
      activePresetId: 'preset-r18',
    };

    tavernQueryMock.mockImplementationOnce(
      () =>
        new Promise<TavernQueryResult>((resolve) => {
          resolveBookA = resolve;
        }),
    );

    useTavernCompatStore.setState({
      moduleUnlocked: true,
      presets: [
        {
          id: 'preset-r18',
          name: 'Preset R18',
          sha256: 'a'.repeat(64),
          importedAt: '2026-12-05T00:00:00Z',
          itemCount: 12,
        },
      ],
      activeScriptButtons: [
        {
          scriptId: 's1',
          scriptName: 'Helper',
          buttons: [{ name: 'Quick Fix', visible: true }],
        },
      ],
    });

    const pendingRead = useTavernCompatStore.getState().loadProjectBinding('/books/book-a');

    // Switch from Book A to Book B before Book A's IPC resolves.
    useAppStore.setState({
      currentProject: makeProject('proj-b', '/books/book-b'),
      projectOpenEpoch: 2,
    });
    runProjectResets();

    // Project-scoped state cleared immediately; global library preserved.
    expect(useTavernCompatStore.getState().activeScriptButtons).toEqual([]);
    expect(useTavernCompatStore.getState().presets).toHaveLength(1);
    expect(useTavernCompatStore.getState().moduleUnlocked).toBe(true);

    // Late Book A response arrives and MUST be discarded.
    resolveBookA({ kind: 'project_binding', binding: bookABinding });
    const result = await pendingRead;
    expect(result).toBeNull();
    expect(useTavernCompatStore.getState().projectBinding).toBeNull();
    expect(useTavernCompatStore.getState().boundProjectPath).toBeNull();
  });

  it('gates first-time tavern-compat mode selection behind mandatory disclaimer and unlocks cleanly', async () => {
    const user = userEvent.setup();
    const saveMock = vi.fn(async () => true);
    const config = makeBaseModelConfig();

    render(<RolesEnhancedGenerationGroup t={tZh} modelConfig={config} save={saveMock} />);

    const tavernCard = screen.getByTestId('enhanced-mode-card-tavern-compat');
    const tavernRadio = tavernCard.querySelector('input[type="radio"]') as HTMLInputElement;
    expect(tavernRadio).toBeTruthy();

    await user.click(tavernRadio);

    // Disclaimer opens; executionMode is NOT saved yet.
    const confirmBtn = await screen.findByTestId('tavern-disclaimer-confirm-btn');
    expect(confirmBtn).toBeDisabled();
    expect(saveMock).not.toHaveBeenCalled();

    // Check consent checkbox -> confirm enabled -> accepts disclaimer & saves tavern-compat mode.
    await user.click(screen.getByTestId('tavern-disclaimer-checkbox'));
    expect(confirmBtn).not.toBeDisabled();
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(tavernMutateAssetMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'accept_disclaimer',
          scope: 'module_unlock',
          targetId: 'tavern-compat-module',
        }),
      );
    });
    await waitFor(() => {
      expect(saveMock).toHaveBeenCalled();
    });
    expect(useTavernCompatStore.getState().moduleUnlocked).toBe(true);

    // Workbench lazy chunk is NOT rendered until the user clicks "Open Workbench".
    expect(workbenchRenderSpy).not.toHaveBeenCalled();
    const openBtn = await screen.findByTestId('tavern-open-workbench-btn');
    await user.click(openBtn);
    expect(await screen.findByTestId('mock-tavern-workbench')).toHaveTextContent('/books/book-a');
  });

  it('hard-disables tavern-compat card on 00000 showcase sandbox', () => {
    useAppStore.setState({
      currentProject: makeProject('00000', '/books/showcase', { isSandboxShowcase: true }),
    });
    const saveMock = vi.fn(async () => true);

    render(
      <RolesEnhancedGenerationGroup t={tZh} modelConfig={makeBaseModelConfig()} save={saveMock} />,
    );

    const tavernCard = screen.getByTestId('enhanced-mode-card-tavern-compat');
    const tavernRadio = tavernCard.querySelector('input[type="radio"]') as HTMLInputElement;
    expect(tavernRadio.disabled).toBe(true);
    expect(tavernQueryMock).not.toHaveBeenCalled();
  });

  it('renders 0 DOM nodes for TavernScriptButtonsMenu when disabled/empty, and triggers button when active', async () => {
    const user = userEvent.setup();

    // Case 1: Disabled track -> strictly 0 DOM nodes.
    useTavernCompatStore.setState({
      boundProjectPath: '/books/book-a',
      projectBinding: createDefaultTavernBinding(),
      activeScriptButtons: [
        {
          scriptId: 'hulu',
          scriptName: 'Hulu Helper',
          buttons: [{ name: '🫧 顺毛急救', visible: true }],
        },
      ],
    });
    const disabledRender = render(
      <TavernScriptButtonsMenu projectPath="/books/book-a" scene="leader_chat" />,
    );
    expect(disabledRender.container.innerHTML).toBe('');
    disabledRender.unmount();

    // Case 2: Track enabled + tavern-compat mode + visible buttons -> renders Fluent trigger & invokes IPC.
    const activeBinding: TavernProjectBinding = {
      ...createDefaultTavernBinding(),
      enabledTracks: { allAges: true, r18: false },
      activationPolicy: 'always_on',
    };
    const buttonsPayload = [
      {
        scriptId: 'hulu',
        scriptName: 'Hulu Helper',
        buttons: [{ name: '🫧 顺毛急救', visible: true }],
      },
    ];
    tavernQueryMock.mockImplementation(
      async (req: TavernQueryRequest): Promise<TavernQueryResult> => {
        if (req.kind === 'script_buttons') {
          return { kind: 'script_buttons', groups: buttonsPayload };
        }
        return { kind: 'project_binding', binding: activeBinding };
      },
    );
    useTavernCompatStore.setState({
      boundProjectPath: '/books/book-a',
      projectBinding: activeBinding,
      activeScriptButtons: buttonsPayload,
    });

    render(
      <TavernScriptButtonsMenu
        projectPath="/books/book-a"
        scene="leader_chat"
        sessionId="sess-1"
      />,
    );

    const trigger = await screen.findByTestId('tavern-script-buttons-trigger');
    await user.click(trigger);
    const menuItem = await screen.findByText('🫧 顺毛急救');
    await user.click(menuItem);

    await waitFor(() => {
      expect(tavernTriggerButtonMock).toHaveBeenCalledWith({
        projectPath: '/books/book-a',
        scriptId: 'hulu',
        buttonName: '🫧 顺毛急救',
        scene: 'leader_chat',
        sessionId: 'sess-1',
      });
    });
  });

  it('bridges push events, opens allowlist approval dialog, and handles SSRF_BLOCKED cleanly', async () => {
    const user = userEvent.setup();

    function BridgeHarness() {
      useTavernCompatEventBridge();
      return <TavernAllowlistApprovalDialog />;
    }

    render(<BridgeHarness />);
    expect(eventHandler).toBeTruthy();

    // 1. sandbox_toast must include attributed plugin prefix.
    act(() => {
      eventHandler?.({
        type: 'sandbox_toast',
        projectId: 'proj-a',
        scriptId: 'hulu',
        level: 'info',
        message: 'Rewrote prompt',
      });
    });
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain('[插件 · hulu]');

    // 2. allowlist_request opens approval dialog and submits allow_once.
    act(() => {
      eventHandler?.({
        type: 'allowlist_request',
        requestId: 'req-1',
        projectId: 'proj-a',
        scriptId: 'hulu',
        scriptName: 'Hulu Helper',
        hostname: 'api.example.com',
        path: '/v1/check',
        method: 'GET',
      });
    });

    expect(await screen.findByTestId('tavern-allowlist-hostname')).toHaveTextContent(
      'api.example.com',
    );
    await user.click(screen.getByTestId('tavern-allowlist-once-btn'));

    await waitFor(() => {
      expect(tavernResolveAllowlistMock).toHaveBeenCalledWith({
        action: 'resolve_pending',
        requestId: 'req-1',
        projectPath: '/books/book-a',
        scriptId: 'hulu',
        hostname: 'api.example.com',
        decision: 'allow_once',
      });
    });
    expect(useTavernCompatStore.getState().pendingAllowlistQueue).toHaveLength(0);

    // 3. SSRF_BLOCKED error surfaces localized toast and dequeues request cleanly.
    tavernResolveAllowlistMock.mockResolvedValueOnce({
      ok: false as const,
      code: 'SSRF_BLOCKED',
      error: 'loopback blocked',
    });
    act(() => {
      eventHandler?.({
        type: 'allowlist_request',
        requestId: 'req-2',
        projectId: 'proj-a',
        scriptId: 'hulu',
        scriptName: 'Hulu Helper',
        hostname: '127.0.0.1',
        path: '/secret',
        method: 'GET',
      });
    });
    expect(await screen.findByTestId('tavern-allowlist-hostname')).toHaveTextContent('127.0.0.1');
    await user.click(screen.getByTestId('tavern-allowlist-permanent-btn'));

    await waitFor(() => {
      expect(useTavernCompatStore.getState().pendingAllowlistQueue).toHaveLength(0);
    });
    expect(useToastStore.getState().toasts.at(-1)?.level).toBe('error');
  });

  it('computes tavern readiness & status capsule without false missing-evaluator warnings', () => {
    const tavernConfig = makeBaseModelConfig({
      enhancedGeneration: {
        ...structuredClone(DEFAULT_ENHANCED_GENERATION_CONFIG),
        manualEnabled: true,
        executionMode: 'tavern-compat',
        tavernEscalationFallback: 'none',
        tracks: {
          allAges: {
            manualEnabled: true,
            sexAuto: { enabled: false, threshold: 'S4' },
            violenceAuto: { enabled: false, threshold: 'V3' },
            executionMode: 'tavern-compat',
            tavernEscalationFallback: 'none',
            postGenerationTagging: false,
            safetyRefusalFallback: true,
          },
          r18: {
            r18TagDirectTrigger: true,
            manualEnabled: false,
            sexAuto: { enabled: false, threshold: 'S4' },
            violenceAuto: { enabled: false, threshold: 'V3' },
            executionMode: 'tavern-compat',
            tavernEscalationFallback: 'tvd',
            postGenerationTagging: true,
            safetyRefusalFallback: true,
          },
        },
      },
    });

    // All-ages track has fallback=none; R18 track has fallback=tvd -> evaluator required for R18 fallback, not directModel.
    const report = evaluateEnhancedReadiness(tavernConfig);
    expect(report.allAgesExecutionMode).toBe('tavern-compat');
    expect(report.r18ExecutionMode).toBe('tavern-compat');
    expect(report.missingItems.map((i) => i.code)).toEqual(['evaluator']);

    // Capsule resolves to 'tavern' when armed on all_ages.
    expect(deriveEnhancedModeCapsuleState(tavernConfig, [], 'all_ages')).toBe('tavern');

    // When both tracks have fallback='none', zero missing items are reported.
    const noFallbackConfig = makeBaseModelConfig({
      enhancedGeneration: {
        ...structuredClone(DEFAULT_ENHANCED_GENERATION_CONFIG),
        manualEnabled: true,
        executionMode: 'tavern-compat',
        tavernEscalationFallback: 'none',
        tracks: {
          allAges: {
            manualEnabled: true,
            sexAuto: { enabled: false, threshold: 'S4' },
            violenceAuto: { enabled: false, threshold: 'V3' },
            executionMode: 'tavern-compat',
            tavernEscalationFallback: 'none',
            postGenerationTagging: false,
            safetyRefusalFallback: true,
          },
          r18: {
            r18TagDirectTrigger: true,
            manualEnabled: false,
            sexAuto: { enabled: false, threshold: 'S4' },
            violenceAuto: { enabled: false, threshold: 'V3' },
            executionMode: 'tavern-compat',
            tavernEscalationFallback: 'none',
            postGenerationTagging: true,
            safetyRefusalFallback: true,
          },
        },
      },
    });
    expect(evaluateEnhancedReadiness(noFallbackConfig).missingItems).toEqual([]);
  });

  it('prevents cross-project bleed during in-flight rollback/allowlist, clears overviewLoading, filters progress, and dedupes dual-mount binding reads', async () => {
    const user = userEvent.setup();

    // 1. M5: setModuleUnlocked during in-flight loadOverview does not stall overviewLoading.
    let resolveOverview!: (res: TavernQueryResult) => void;
    tavernQueryMock.mockImplementationOnce(
      () =>
        new Promise<TavernQueryResult>((resolve) => {
          resolveOverview = resolve;
        }),
    );
    const inFlightOverview = useTavernCompatStore.getState().loadOverview('/books/book-a');
    expect(useTavernCompatStore.getState().overviewLoading).toBe(true);
    useTavernCompatStore.getState().setModuleUnlocked(true);
    expect(useTavernCompatStore.getState().overviewLoading).toBe(false);
    expect(useTavernCompatStore.getState().moduleUnlocked).toBe(true);
    resolveOverview({
      kind: 'overview',
      moduleUnlocked: false,
      presets: [],
      scripts: [],
      regexSets: [],
      binding: createDefaultTavernBinding(),
    });
    await inFlightOverview;
    expect(useTavernCompatStore.getState().moduleUnlocked).toBe(true);
    expect(useTavernCompatStore.getState().overviewLoading).toBe(false);

    // 2. M5: matrix_compile_progress drops mismatched presets and cross-project progress.
    useTavernCompatStore.setState({
      boundProjectPath: '/books/book-a',
      projectBinding: { ...createDefaultTavernBinding(), activePresetId: 'preset-a' },
    });
    useTavernCompatStore.getState().applyPushEvent({
      type: 'matrix_compile_progress',
      presetId: 'preset-other',
      completed: 2,
      total: 10,
      backend: 'heuristic_fallback',
    });
    expect(useTavernCompatStore.getState().compileProgress).toBeNull();
    useTavernCompatStore.getState().applyPushEvent({
      type: 'matrix_compile_progress',
      presetId: 'preset-a',
      completed: 3,
      total: 10,
      backend: 'heuristic_fallback',
    });
    expect(useTavernCompatStore.getState().compileProgress?.completed).toBe(3);

    // 3. M5: in-flight binding save failure rollback after project switch MUST NOT overwrite Book B.
    let resolveSave!: (res: { ok: false; code: 'IO_ERROR'; error: string }) => void;
    tavernSaveProjectBindingMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      boundProjectPath: '/books/book-a',
      editingScope: 'project',
      hasProjectOverride: true,
      projectBinding: {
        ...createDefaultTavernBinding(),
        enabledTracks: { allAges: false, r18: true },
      },
    });
    const slotView = render(
      <TavernEnhancedModeSlot
        selectedTrack="all_ages"
        escalationFallback="none"
        onEscalationFallbackChange={() => {}}
        projectPath="/books/book-a"
        isSandboxShowcase={false}
      />,
    );
    await waitFor(() => {
      expect(tavernSaveProjectBindingMock).toHaveBeenCalledTimes(1);
    });
    // Switch to Book B before Book A save fails.
    useAppStore.setState({
      currentProject: makeProject('proj-b', '/books/book-b'),
      projectOpenEpoch: 2,
    });
    runProjectResets();
    resolveSave({ ok: false, code: 'IO_ERROR', error: 'disk full' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(useTavernCompatStore.getState().projectBinding).toBeNull();
    expect(useTavernCompatStore.getState().boundProjectPath).toBeNull();
    slotView.unmount();

    // 4. M5: in-flight allowlist resolution after project switch MUST NOT write Book A entries into Book B.
    useAppStore.setState({
      currentProject: makeProject('proj-a', '/books/book-a'),
      projectOpenEpoch: 3,
    });
    runProjectResets();
    let resolveAllowlist!: (res: {
      ok: true;
      entries: Array<{
        id: string;
        projectId: string;
        scriptId: string;
        hostname: string;
        decision: 'allow_permanent';
        createdAt: string;
      }>;
    }) => void;
    tavernResolveAllowlistMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAllowlist = resolve;
        }),
    );
    useTavernCompatStore.getState().enqueueAllowlistRequest({
      requestId: 'req-switch',
      projectId: 'proj-a',
      scriptId: 'hulu',
      scriptName: 'Hulu',
      hostname: 'stale.example.com',
      path: '/x',
      method: 'GET',
    });
    const allowlistView = render(<TavernAllowlistApprovalDialog />);
    await user.click(await screen.findByTestId('tavern-allowlist-permanent-btn'));
    useAppStore.setState({
      currentProject: makeProject('proj-b', '/books/book-b'),
      projectOpenEpoch: 4,
    });
    runProjectResets();
    resolveAllowlist({
      ok: true,
      entries: [
        {
          id: 'e1',
          projectId: 'proj-a',
          scriptId: 'hulu',
          hostname: 'stale.example.com',
          decision: 'allow_permanent',
          createdAt: '2026-12-05T00:00:00Z',
        },
      ],
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(useTavernCompatStore.getState().allowlistEntries).toEqual([]);
    allowlistView.unmount();

    // 5. m2 + M-R2-3: dual-mounted TavernScriptButtonsMenu deduplicates loadProjectBinding to 1 IPC call,
    //    5-digit projectId projects match exact derived `proj-<sha256[0..16]>` AND strictly reject other books.
    const bookAlphaPath = 'C:\\Books\\Alpha-书目';
    const bookBetaPath = 'C:\\Books\\Beta-书目';
    const expectedAlphaDerived = `proj-${createHash('sha256').update('c:/books/alpha-书目', 'utf-8').digest('hex').slice(0, 16)}`;
    const expectedBetaDerived = `proj-${createHash('sha256').update('c:/books/beta-书目', 'utf-8').digest('hex').slice(0, 16)}`;
    expect(deriveTavernProjectIdFromPath(bookAlphaPath)).toBe(expectedAlphaDerived);
    expect(deriveTavernProjectIdFromPath('c:/books/alpha-书目/')).toBe(expectedAlphaDerived);

    useAppStore.setState({
      currentProject: makeProject('00001', bookAlphaPath),
      projectOpenEpoch: 5,
    });
    runProjectResets();
    tavernQueryMock.mockClear();
    const dualMount = render(
      <>
        <TavernScriptButtonsMenu projectPath={bookAlphaPath} scene="leader_chat" />
        <TavernScriptButtonsMenu projectPath={bookAlphaPath} scene="chapter_draft" />
      </>,
    );
    await waitFor(() => {
      expect(tavernQueryMock).toHaveBeenCalledTimes(1);
    });

    // 5-digit projectId ('00001') MUST accept exact derived `proj-<sha256>` for Alpha AND explicit '00001',
    // while strictly REJECTING Beta's derived `proj-<sha256>` and arbitrary IDs.
    expect(matchesTavernEventProjectId('00001')).toBe(true);
    expect(matchesTavernEventProjectId(expectedAlphaDerived)).toBe(true);
    expect(matchesTavernEventProjectId(expectedBetaDerived)).toBe(false);
    expect(matchesTavernEventProjectId('00002')).toBe(false);

    useTavernCompatStore.getState().applyPushEvent({
      type: 'allowlist_request',
      requestId: 'req-beta-cross-bleed',
      projectId: expectedBetaDerived,
      scriptId: 'hulu',
      scriptName: 'Hulu',
      hostname: 'beta.example.com',
      path: '/',
      method: 'GET',
    });
    expect(useTavernCompatStore.getState().pendingAllowlistQueue).toHaveLength(0);

    useTavernCompatStore.getState().applyPushEvent({
      type: 'allowlist_request',
      requestId: 'req-alpha-derived',
      projectId: expectedAlphaDerived,
      scriptId: 'hulu',
      scriptName: 'Hulu',
      hostname: 'alpha.example.com',
      path: '/',
      method: 'GET',
    });
    expect(useTavernCompatStore.getState().pendingAllowlistQueue).toHaveLength(1);
    expect(useTavernCompatStore.getState().pendingAllowlistQueue[0]?.requestId).toBe(
      'req-alpha-derived',
    );
    dualMount.unmount();
  });

  it('supports no-project global editing, scope switching, and reset-to-global confirmation', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(shells, 'requestConfirm').mockResolvedValue(true);

    // 1. No open project: global editing unlocked; project scope disabled.
    useAppStore.setState({ currentProject: null, projectOpenEpoch: 10 });
    runProjectResets();
    tavernSaveProjectBindingMock.mockClear();
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      globalBinding: createDefaultTavernBinding(),
    });

    const noProjView = render(
      <TavernEnhancedModeSlot
        selectedTrack="all_ages"
        escalationFallback="none"
        onEscalationFallbackChange={() => {}}
        projectPath={null}
        isSandboxShowcase={false}
      />,
    );

    expect(screen.getByTestId('tavern-scope-project')).toBeDisabled();
    expect(screen.queryByTestId('tavern-track-all-ages-switch')).toBeNull();
    await waitFor(() => {
      expect(tavernSaveProjectBindingMock).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'global' }),
      );
    });
    expect(tavernSaveProjectBindingMock.mock.calls[0]?.[0]?.projectPath).toBeUndefined();
    noProjView.unmount();

    // 2. Open project inheriting global: shows inheriting notice when switched to project scope.
    const globalWithRule: TavernProjectBinding = {
      ...createDefaultTavernBinding(),
      enabledTracks: { allAges: true, r18: false },
      tracks: {
        allAges: {
          enabled: true,
          activationPolicy: 'on_refusal_escalation',
          styleSovereignty: 'tavern_auto_yield',
          routingMode: 'native_per_role',
          activePresetId: 'preset-global',
          enabledScriptIds: [],
          isolatedScriptIds: [],
          enabledRegexIds: [],
          sceneOverrides: {},
          matrixUserOverrides: [],
          derivedLeaderExcerpts: [],
          modelOverrides: [{ id: 'g-rule-1', modelId: 'gpt-5', presetId: null, enabled: true }],
        },
        r18: {
          enabled: false,
          activationPolicy: 'on_refusal_escalation',
          styleSovereignty: 'tavern_auto_yield',
          routingMode: 'native_per_role',
          activePresetId: null,
          enabledScriptIds: [],
          isolatedScriptIds: [],
          enabledRegexIds: [],
          sceneOverrides: {},
          matrixUserOverrides: [],
          derivedLeaderExcerpts: [],
          modelOverrides: [],
        },
      },
    };
    useAppStore.setState({
      currentProject: makeProject('proj-c', '/books/book-c'),
      projectOpenEpoch: 11,
    });
    runProjectResets();
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      boundProjectPath: '/books/book-c',
      globalBinding: globalWithRule,
      projectBinding: globalWithRule,
      hasProjectOverride: false,
      editingScope: 'global',
      presets: [
        {
          id: 'preset-global',
          name: 'Global Preset',
          sha256: 'a'.repeat(64),
          importedAt: '2026-12-05T00:00:00Z',
          itemCount: 5,
        },
      ],
    });

    const projView = render(
      <TavernEnhancedModeSlot
        selectedTrack="all_ages"
        escalationFallback="none"
        onEscalationFallbackChange={() => {}}
        projectPath="/books/book-c"
        isSandboxShowcase={false}
      />,
    );

    await user.click(screen.getByTestId('tavern-scope-project'));
    expect(screen.getByTestId('tavern-project-inheriting-notice')).toBeInTheDocument();

    // 3. Project override active: shows override badge, reset button, and inherited global rule.
    act(() => {
      useTavernCompatStore.setState({ hasProjectOverride: true });
    });
    expect(screen.getByTestId('tavern-project-override-badge')).toBeInTheDocument();

    // Open rules expander by clicking Add button, check inherited global rule renders.
    await user.click(screen.getByTestId('tavern-model-override-add-btn'));
    expect(screen.getByTestId('tavern-model-override-global-group')).toBeInTheDocument();
    expect(screen.getByTestId('tavern-model-override-global-row-g-rule-1')).toBeInTheDocument();

    // Trigger reset to global.
    tavernSaveProjectBindingMock.mockResolvedValueOnce({
      ok: true as const,
      binding: globalWithRule,
      scope: 'project' as const,
      hasProjectOverride: false,
    });
    await user.click(screen.getByTestId('tavern-reset-to-global-btn'));
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(tavernSaveProjectBindingMock).toHaveBeenCalledWith({
        scope: 'project',
        projectPath: '/books/book-c',
        resetToGlobal: true,
      });
    });
    expect(useTavernCompatStore.getState().hasProjectOverride).toBe(false);
    expect(useTavernCompatStore.getState().editingScope).toBe('global');
    confirmSpy.mockRestore();
    projView.unmount();
  });

  it('adds, validates duplicates, toggles without toast, edits, and deletes channel/model override rules', async () => {
    const user = userEvent.setup();
    const modelConfig = makeBaseModelConfig({
      keys: [
        {
          id: 'key-openrouter',
          name: 'OpenRouter',
          protocol: 'openai-compatible',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKey: '',
          models: [{ id: 'claude-4', capability: 'chat', alias: 'Claude 4', enabled: true }],
        },
      ],
    });
    useAppStore.setState({ modelConfig, currentProject: null, projectOpenEpoch: 12 });
    runProjectResets();
    useToastStore.setState({ toasts: [] });
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      globalBinding: createDefaultTavernBinding(),
      presets: [
        {
          id: 'preset-a',
          name: 'Style Alpha',
          sha256: 'b'.repeat(64),
          importedAt: '2026-12-05T00:00:00Z',
          itemCount: 8,
        },
      ],
    });

    render(
      <TavernEnhancedModeSlot
        selectedTrack="all_ages"
        escalationFallback="none"
        onEscalationFallbackChange={() => {}}
        projectPath={null}
        isSandboxShowcase={false}
        modelConfig={modelConfig}
      />,
    );

    // Add a key+model rule with "disable preset" (presetId: null).
    await user.click(screen.getByTestId('tavern-model-override-add-btn'));
    const modelInput = screen.getByTestId('tavern-model-override-model-input');
    await user.type(modelInput, 'claude-4');
    await user.selectOptions(
      screen.getByTestId('tavern-model-override-preset-select'),
      '__disable_preset__',
    );
    await user.click(screen.getByTestId('tavern-model-override-save-btn'));

    await waitFor(() => {
      const saved = useTavernCompatStore.getState().globalBinding?.tracks?.allAges?.modelOverrides;
      expect(saved).toHaveLength(1);
      expect(saved?.[0]?.keyId).toBe('key-openrouter');
      expect(saved?.[0]?.modelId).toBe('claude-4');
      expect(saved?.[0]?.presetId).toBeNull();
    });

    const ruleId =
      useTavernCompatStore.getState().globalBinding!.tracks!.allAges!.modelOverrides[0]!.id;

    // Duplicate rule shows inline FieldError and blocks save.
    await user.click(screen.getByTestId('tavern-model-override-add-btn'));
    await user.type(screen.getByTestId('tavern-model-override-model-input'), 'claude-4');
    await user.click(screen.getByTestId('tavern-model-override-save-btn'));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await user.click(screen.getByTestId('tavern-model-override-cancel-btn'));

    // Toggle rule enabled switch -> zero-echo (no toast added).
    const toastCountBefore = useToastStore.getState().toasts.length;
    await user.click(screen.getByTestId(`tavern-model-override-switch-${ruleId}`));
    await waitFor(() => {
      const rule =
        useTavernCompatStore.getState().globalBinding?.tracks?.allAges?.modelOverrides[0];
      expect(rule?.enabled).toBe(false);
    });
    expect(useToastStore.getState().toasts.length).toBe(toastCountBefore);

    // Edit rule to assign preset-a.
    await user.click(screen.getByTestId(`tavern-model-override-edit-${ruleId}`));
    await user.selectOptions(screen.getByTestId('tavern-model-override-preset-select'), 'preset-a');
    await user.click(screen.getByTestId('tavern-model-override-save-btn'));
    await waitFor(() => {
      const rule =
        useTavernCompatStore.getState().globalBinding?.tracks?.allAges?.modelOverrides[0];
      expect(rule?.presetId).toBe('preset-a');
    });

    // Delete rule.
    await user.click(screen.getByTestId(`tavern-model-override-delete-${ruleId}`));
    await waitFor(() => {
      expect(
        useTavernCompatStore.getState().globalBinding?.tracks?.allAges?.modelOverrides,
      ).toHaveLength(0);
    });
  });

  it('clears inherited global r18.enabled when creating first all-ages project override and handles global compile progress', async () => {
    const user = userEvent.setup();
    const globalWithR18On: TavernProjectBinding = {
      ...createDefaultTavernBinding(),
      enabledTracks: { allAges: false, r18: true },
      tracks: {
        allAges: {
          enabled: false,
          activationPolicy: 'on_refusal_escalation',
          styleSovereignty: 'tavern_auto_yield',
          routingMode: 'native_per_role',
          activePresetId: 'preset-global-aa',
          enabledScriptIds: [],
          isolatedScriptIds: [],
          enabledRegexIds: [],
          sceneOverrides: {},
          matrixUserOverrides: [],
          derivedLeaderExcerpts: [],
          modelOverrides: [],
        },
        r18: {
          enabled: true,
          activationPolicy: 'on_refusal_escalation',
          styleSovereignty: 'tavern_auto_yield',
          routingMode: 'native_per_role',
          activePresetId: 'preset-global-r18',
          enabledScriptIds: [],
          isolatedScriptIds: [],
          enabledRegexIds: [],
          sceneOverrides: {},
          matrixUserOverrides: [],
          derivedLeaderExcerpts: [],
          modelOverrides: [],
        },
      },
    };

    // 1. matrix_compile_progress works with no open project and reads tracks.allAges.activePresetId.
    useAppStore.setState({ currentProject: null, projectOpenEpoch: 20 });
    runProjectResets();
    useTavernCompatStore.setState({
      globalBinding: globalWithR18On,
      editingScope: 'global',
    });
    useTavernCompatStore.getState().applyPushEvent({
      type: 'matrix_compile_progress',
      presetId: 'preset-global-aa',
      completed: 4,
      total: 10,
      backend: 'heuristic_fallback',
    });
    expect(useTavernCompatStore.getState().compileProgress?.completed).toBe(4);

    // 2. All-ages project inheriting global R18-on binding clears r18.enabled on first project save.
    useAppStore.setState({
      currentProject: makeProject('proj-aa', '/books/book-all-ages'),
      projectOpenEpoch: 21,
    });
    runProjectResets();
    tavernSaveProjectBindingMock.mockClear();
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      boundProjectPath: '/books/book-all-ages',
      globalBinding: globalWithR18On,
      projectBinding: globalWithR18On,
      hasProjectOverride: false,
      editingScope: 'project',
    });

    render(
      <TavernEnhancedModeSlot
        selectedTrack="all_ages"
        escalationFallback="none"
        onEscalationFallbackChange={() => {}}
        projectPath="/books/book-all-ages"
        isSandboxShowcase={false}
      />,
    );
    // Mount auto-backfill when inheriting global (`hasProjectOverride: false`) writes ONLY global scope (never silently creates a project override).
    await waitFor(() => {
      expect(tavernSaveProjectBindingMock).toHaveBeenCalledTimes(1);
    });
    const backfillCall = tavernSaveProjectBindingMock.mock.calls[0]?.[0] as {
      scope?: string;
      binding: TavernProjectBinding;
    };
    expect(backfillCall.scope).toBe('global');
    expect(backfillCall.binding.tracks?.allAges?.enabled).toBe(true);
    expect(backfillCall.binding.tracks?.r18?.enabled).toBe(true);

    // Explicit user edit in project scope creates the first project override and clears r18.enabled.
    tavernSaveProjectBindingMock.mockClear();
    await user.click(screen.getByTestId('tavern-activation-always_on'));
    await waitFor(() => {
      expect(tavernSaveProjectBindingMock).toHaveBeenCalledTimes(1);
    });
    const sent = tavernSaveProjectBindingMock.mock.calls[0]?.[0] as {
      scope?: string;
      binding: TavernProjectBinding;
    };
    expect(sent.scope).toBe('project');
    expect(sent.binding.tracks?.allAges?.enabled).toBe(true);
    expect(sent.binding.tracks?.r18?.enabled).toBe(false);
    expect(sent.binding.enabledTracks.r18).toBe(false);
  });

  it('preserves globalBinding.tracks.r18 when an all-ages project runs resetProjectToGlobal', async () => {
    const globalWithR18On: TavernProjectBinding = {
      ...createDefaultTavernBinding(),
      enabledTracks: { allAges: true, r18: true },
      tracks: {
        allAges: {
          enabled: true,
          activationPolicy: 'on_refusal_escalation',
          styleSovereignty: 'tavern_auto_yield',
          routingMode: 'native_per_role',
          activePresetId: 'preset-global-aa',
          enabledScriptIds: [],
          isolatedScriptIds: [],
          enabledRegexIds: [],
          sceneOverrides: {},
          matrixUserOverrides: [],
          derivedLeaderExcerpts: [],
          modelOverrides: [],
        },
        r18: {
          enabled: true,
          activationPolicy: 'on_refusal_escalation',
          styleSovereignty: 'tavern_auto_yield',
          routingMode: 'native_per_role',
          activePresetId: 'preset-global-r18',
          enabledScriptIds: [],
          isolatedScriptIds: [],
          enabledRegexIds: [],
          sceneOverrides: {},
          matrixUserOverrides: [],
          derivedLeaderExcerpts: [],
          modelOverrides: [],
        },
      },
    };
    const sanitizedProjectFallback: TavernProjectBinding = {
      ...globalWithR18On,
      enabledTracks: { allAges: true, r18: false },
      tracks: {
        ...globalWithR18On.tracks,
        r18: {
          ...globalWithR18On.tracks!.r18!,
          enabled: false,
          activePresetId: null,
        },
      },
    };

    useAppStore.setState({
      currentProject: makeProject('proj-aa-reset', '/books/book-all-ages-reset'),
      projectOpenEpoch: 22,
    });
    runProjectResets();
    useTavernCompatStore.setState({
      overviewLoaded: true,
      moduleUnlocked: true,
      boundProjectPath: '/books/book-all-ages-reset',
      globalBinding: globalWithR18On,
      projectBinding: sanitizedProjectFallback,
      hasProjectOverride: true,
      editingScope: 'project',
    });

    tavernSaveProjectBindingMock.mockResolvedValueOnce({
      ok: true,
      binding: sanitizedProjectFallback,
      scope: 'project',
      hasProjectOverride: false,
    });
    tavernQueryMock.mockResolvedValueOnce({
      kind: 'global_binding',
      binding: globalWithR18On,
    });

    const res = await useTavernCompatStore
      .getState()
      .resetProjectToGlobal('/books/book-all-ages-reset');
    expect(res.ok).toBe(true);

    // Immediately after reset, globalBinding MUST still keep tracks.r18 intact (never overwritten by sanitized project fallback)
    const stateAfterReset = useTavernCompatStore.getState();
    expect(stateAfterReset.hasProjectOverride).toBe(false);
    expect(stateAfterReset.editingScope).toBe('global');
    expect(stateAfterReset.projectBinding?.tracks?.r18?.enabled).toBe(false);
    expect(stateAfterReset.globalBinding?.tracks?.r18?.enabled).toBe(true);
    expect(stateAfterReset.globalBinding?.tracks?.r18?.activePresetId).toBe('preset-global-r18');

    await waitFor(() => {
      expect(tavernQueryMock).toHaveBeenCalledWith({ kind: 'global_binding' });
    });
    expect(useTavernCompatStore.getState().globalBinding?.tracks?.r18?.enabled).toBe(true);
  });
});
