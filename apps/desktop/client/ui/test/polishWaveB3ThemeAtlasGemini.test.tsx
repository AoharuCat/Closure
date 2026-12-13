// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  classifyGeminiThinkingFamily,
  resolveGoogleThinkingConfig,
  type ClosureDesktopApi,
  type ModelConfig,
  type UserPreferencesConfig,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  makeAtlasCommand,
  redoAtlasCommand,
  undoAtlasCommand,
  type AtlasWorkspace as Workspace,
  type CollectionName,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { ComposerModelMenu } from '../src/features/agent-panel/composer/ComposerModelMenu';
import {
  resolveGeminiThinkingSupport,
  slotThinkingInfo,
} from '../src/features/model-settings/rolesModel';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { AppearanceSettingsPage } from '../src/shared/components/settings/AppearanceSettingsPage';
import {
  _resetCustomThemeCacheForTest,
  DEFAULT_CUSTOM_THEME_SEED,
  flushCustomThemePersistenceForTest,
  getCustomThemeSeed,
} from '../src/shared/themes/customThemeEngine';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { selectReplayableAtlasHistoryTargets } from '../src/features/atlas/AtlasEditor';
import type { EditorDelivery } from '../src/features/atlas/ports';
import { STORAGE_KEYS, writeTypedJsonStorage } from '../src/shared/store/storage';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';
import { sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

function makeGeminiConfig(
  modelId: string,
  protocol: 'google-generative-ai' | 'google-vertex' | 'openai-compatible' = 'google-generative-ai',
): ModelConfig {
  return {
    keys: [
      {
        id: 'key-google',
        name: 'Google Main',
        protocol,
        apiKey: 'secret',
        models: [
          { id: 'gemini-2.5-pro', alias: 'Gemini 2.5 Pro', enabled: true, capability: 'text' },
          { id: 'gemini-4-pro', alias: 'Gemini 4 Pro', enabled: true, capability: 'text' },
          { id: 'gemini-5-flash', alias: 'Gemini 5 Flash', enabled: true, capability: 'text' },
          {
            id: 'gemini-pro-latest',
            alias: 'Gemini Pro Latest',
            enabled: true,
            capability: 'text',
          },
          {
            id: 'gemini-exp-202611',
            alias: 'Gemini Exp 202611',
            enabled: true,
            capability: 'text',
          },
          { id: 'gemma-4-27b', alias: 'Gemma 4 27B', enabled: true, capability: 'text' },
          { id: 'gemini-1.5-pro', alias: 'Gemini 1.5 Pro', enabled: true, capability: 'text' },
        ],
      },
    ],
    activeKeyId: 'key-google',
    activeModelId: modelId,
    taskModels: {
      dialogue: { keyId: 'key-google', modelId },
    },
  } as ModelConfig;
}

describe('Wave B3 · 8A-UI Gemini thinking forward-compat in rolesModel & ComposerModelMenu', () => {
  beforeEach(() => {
    localStorage.clear();
    useToastStore.setState({ toasts: [] });
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      settings: {
        listTaskPresets: vi.fn().mockResolvedValue([]),
        applyTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('keeps gemini-2.5-pro off selectable without error, consistent with backend clamp to budget 128', async () => {
    const user = userEvent.setup();
    const setModelConfig = vi.fn();

    expect(classifyGeminiThinkingFamily('gemini-2.5-pro')).toBe('budget-25-pro');
    expect(resolveGoogleThinkingConfig({ level: 'off' }, 'gemini-2.5-pro')).toEqual({
      includeThoughts: false,
      thinkingBudget: 128,
    });
    expect(resolveGeminiThinkingSupport('gemini-2.5-pro')).toMatchObject({
      family: 'budget-25-pro',
      supported: true,
      offLegal: true,
      customHint: 'numeric',
    });

    render(
      <ComposerModelMenu
        modelConfig={makeGeminiConfig('gemini-2.5-pro')}
        agentMessages={[]}
        disabled={false}
        onSetModelConfig={setModelConfig}
        onLoadModelConfig={vi.fn()}
        onOpenSettingsPresets={vi.fn()}
        onNewConversation={vi.fn()}
        t={(k) => k}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'agent.composerModelMenuAria' }));
    const offBtn = await screen.findByRole('button', { name: 'settings.thinkingOff' });
    expect(offBtn).toBeEnabled();
    await user.click(offBtn);

    expect(setModelConfig).toHaveBeenCalledTimes(1);
    expect(setModelConfig.mock.calls[0]![0].taskModels.dialogue).toEqual({
      keyId: 'key-google',
      modelId: 'gemini-2.5-pro',
      thinking: 'off',
    });
  });

  it.each([
    'gemini-4-pro',
    'gemini-5-flash',
    'gemini-pro-latest',
    'gemini-exp-202611',
    'gemma-4-27b',
  ])(
    'exposes and switches thinking levels cleanly for future Gemini model %s without hardcoded blocking',
    async (modelId) => {
      const user = userEvent.setup();
      const setModelConfig = vi.fn();

      const info = slotThinkingInfo({ keyId: 'key-google', modelId }, 'google-generative-ai');
      expect(info).not.toBeNull();
      expect(info?.protocolSupported).toBe(true);
      expect(info?.offLegal).toBe(true);
      expect(info?.levels).toEqual(['off', 'low', 'medium', 'high', 'max']);

      render(
        <ComposerModelMenu
          modelConfig={makeGeminiConfig(modelId)}
          agentMessages={[]}
          disabled={false}
          onSetModelConfig={setModelConfig}
          onLoadModelConfig={vi.fn()}
          onOpenSettingsPresets={vi.fn()}
          onNewConversation={vi.fn()}
          t={(k) => k}
        />,
      );

      await user.click(screen.getByRole('button', { name: 'agent.composerModelMenuAria' }));
      const offBtn = await screen.findByRole('button', { name: 'settings.thinkingOff' });
      const highBtn = await screen.findByRole('button', { name: 'settings.thinkingHigh' });
      expect(offBtn).toBeEnabled();
      expect(highBtn).toBeEnabled();

      await user.click(highBtn);
      expect(setModelConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          taskModels: expect.objectContaining({
            dialogue: expect.objectContaining({ modelId, thinking: 'high' }),
          }),
        }),
      );
    },
  );

  it('hides thinking controls for legacy gemini-1.5-pro and drops stale thinking when switching to it', async () => {
    const user = userEvent.setup();
    const setModelConfig = vi.fn();
    const config = makeGeminiConfig('gemini-4-pro');
    config.taskModels!.dialogue!.thinking = 'high';

    render(
      <ComposerModelMenu
        modelConfig={config}
        agentMessages={[]}
        disabled={false}
        onSetModelConfig={setModelConfig}
        onLoadModelConfig={vi.fn()}
        onOpenSettingsPresets={vi.fn()}
        onNewConversation={vi.fn()}
        t={(k) => k}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'agent.composerModelMenuAria' }));
    await user.click(await screen.findByRole('menuitem', { name: /Gemini 1\.5 Pro/ }));

    expect(setModelConfig).toHaveBeenCalledTimes(1);
    expect(setModelConfig.mock.calls[0]![0].taskModels.dialogue).toEqual({
      keyId: 'key-google',
      modelId: 'gemini-1.5-pro',
    });

    cleanup();
    render(
      <ComposerModelMenu
        modelConfig={makeGeminiConfig('gemini-1.5-pro')}
        agentMessages={[]}
        disabled={false}
        onSetModelConfig={vi.fn()}
        onLoadModelConfig={vi.fn()}
        onOpenSettingsPresets={vi.fn()}
        onNewConversation={vi.fn()}
        t={(k) => k}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'agent.composerModelMenuAria' }));
    expect(screen.queryByRole('group', { name: 'agent.composerThinkingLabel' })).toBeNull();
  });
});

describe('Wave B3 · 12A-UI-1 customTheme preferences IPC persistence & one-time localStorage migration', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetCustomThemeCacheForTest();
    delete document.documentElement.dataset.customTheme;
    document.documentElement.style.cssText = '';
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    useAppStore.setState({
      theme: 'light',
      themePalette: 'sakura',
      resolvedLocale: 'zh-CN',
    } as never);
  });

  afterEach(() => {
    cleanup();
    _resetCustomThemeCacheForTest();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    vi.unstubAllGlobals();
  });

  it('ClosureFluentProvider hydrates preferences.yaml on startup and migrates legacy localStorage once', async () => {
    const legacySeed = { enabled: true, accent: '#7aa2f7', surface: '#161822', ink: '#e2e6f3' };
    writeTypedJsonStorage(STORAGE_KEYS.customThemeSeed, legacySeed);

    let diskPrefs: UserPreferencesConfig = {
      preferencesPresence: 'present',
      theme: 'light',
      locale: 'zh-CN',
      themePalette: 'serene',
      wallpaperOpacity: 0.85,
    };
    const loadUserPreferences = vi.fn(async () => ({ ...diskPrefs }));
    const saveUserPreferences = vi.fn(async (next: UserPreferencesConfig) => {
      diskPrefs = { ...next };
    });
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      settings: { loadUserPreferences, saveUserPreferences },
    };

    render(
      <ClosureFluentProvider>
        <div>app-body</div>
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(saveUserPreferences).toHaveBeenCalledTimes(1));
    expect(saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: 'light',
        locale: 'zh-CN',
        themePalette: 'serene',
        wallpaperOpacity: 0.85,
        customTheme: legacySeed,
      }),
    );
    expect(document.documentElement.dataset.customTheme).toBe('on');
    expect(document.documentElement.style.getPropertyValue('--closure-custom-surface')).toBe(
      '#161822',
    );

    // Restart simulation: main now returns persisted customTheme -> zero additional migration saves
    cleanup();
    _resetCustomThemeCacheForTest();
    localStorage.clear();

    render(
      <ClosureFluentProvider>
        <div>restarted-app</div>
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(getCustomThemeSeed()).toEqual(legacySeed));
    expect(document.documentElement.dataset.customTheme).toBe('on');
    expect(saveUserPreferences).toHaveBeenCalledTimes(1);
  });

  it('AppearanceSettingsPage persists customTheme toggles, color picks, starters, and reset to preferences.yaml while keeping localStorage fallback', async () => {
    const user = userEvent.setup();
    let diskPrefs: UserPreferencesConfig = {
      preferencesPresence: 'present',
      theme: 'dark',
      locale: 'zh-CN',
      themePalette: 'sakura',
    };
    const loadUserPreferences = vi.fn(async () => ({ ...diskPrefs }));
    const saveUserPreferences = vi.fn(async (next: UserPreferencesConfig) => {
      diskPrefs = { ...next };
    });
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      settings: {
        loadUserPreferences,
        saveUserPreferences,
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };

    const props = {
      t: (k: string, params?: Record<string, string | number>) => translate('zh-CN', k, params),
      theme: 'dark' as const,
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
      wallpaperOpacity: 1,
      setWallpaperOpacity: vi.fn(),
      wallpaperFrostBlur: 0,
      setWallpaperFrostBlur: vi.fn(),
      interfaceScale: 1,
      setInterfaceScale: vi.fn(),
    };

    render(<AppearanceSettingsPage {...props} />);
    await flushCustomThemePersistenceForTest();

    // Toggle custom theme ON -> persists to preferences.yaml
    const toggle = screen.getByRole('switch', {
      name: translate('zh-CN', 'settings.customThemeEnable'),
    });
    await user.click(toggle);
    await waitFor(() => expect(saveUserPreferences).toHaveBeenCalled());
    expect(diskPrefs.customTheme).toEqual({ ...DEFAULT_CUSTOM_THEME_SEED, enabled: true });
    expect(diskPrefs.themePalette).toBe('sakura');

    // Pick a starter preset -> persists dark surface to preferences.yaml
    await user.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'settings.customThemeStarterMidnight'),
      }),
    );
    await waitFor(() => expect(diskPrefs.customTheme?.surface).toBe('#161822'));
    expect(diskPrefs.customTheme).toEqual({
      enabled: true,
      accent: '#7aa2f7',
      surface: '#161822',
      ink: '#e2e6f3',
    });

    // Click Reset -> persists enabled: false default to preferences.yaml and clears localStorage
    await user.click(
      screen.getByRole('button', { name: translate('zh-CN', 'settings.customThemeReset') }),
    );
    await waitFor(() => expect(diskPrefs.customTheme).toEqual(DEFAULT_CUSTOM_THEME_SEED));
    expect(localStorage.getItem(STORAGE_KEYS.customThemeSeed)).toBeNull();

    // Non-Electron environment degrades cleanly to localStorage without throwing
    cleanup();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    _resetCustomThemeCacheForTest();
    render(<AppearanceSettingsPage {...props} />);
    fireEvent.change(screen.getByTestId('custom-theme-input-accent'), {
      target: { value: '#4e7a5b' },
    });
    expect(getCustomThemeSeed()).toMatchObject({ enabled: true, accent: '#4e7a5b' });
    expect(localStorage.getItem(STORAGE_KEYS.customThemeSeed)).toContain('#4e7a5b');
  });
});

describe('Wave B3 · 12A-UI-2 AtlasEditor classic linear Undo/Redo stack', () => {
  it('supports LIFO consecutive Undo -> Redo and repeated Undo <-> Redo cycles without false conflicts', () => {
    let ws: Workspace = sharedUiWorkspace('proj-linear-ui');
    const actor = { id: 'author-1', kind: 'author' as const };
    const rename = (opId: string, objectId: 'hall' | 'kitchen', title: string) => {
      const res = applyAtlasCommand(
        ws,
        makeAtlasCommand(ws, { operationId: opId, projectId: ws.projectId, actor }, [
          {
            op: 'put',
            collection: 'objects',
            id: objectId,
            value: { ...ws.objects[objectId]!, title },
          },
        ]),
      );
      expect(res.receipt.status).toBe('applied');
      ws = res.workspace;
    };

    rename('op-1', 'hall', 'Hall 1');
    rename('op-2', 'kitchen', 'Kitchen 1');
    rename('op-3', 'hall', 'Hall 2');

    // Consecutive Undo x3 -> LIFO Redo stack
    for (let i = 1; i <= 3; i += 1) {
      const { undoTarget } = selectReplayableAtlasHistoryTargets(ws);
      expect(undoTarget).toBeDefined();
      const res = undoAtlasCommand(ws, undoTarget!.operationId, {
        operationId: `u-${i}`,
        projectId: ws.projectId,
        baseRevision: ws.revision,
        actor,
      });
      expect(res.receipt.status).toBe('applied');
      ws = res.workspace;
    }
    expect(selectReplayableAtlasHistoryTargets(ws).undoTarget).toBeUndefined();
    expect(ws.objects.hall?.title).toBe('Hall');
    expect(ws.objects.kitchen?.title).toBe('Kitchen');

    // Consecutive LIFO Redo x3
    const expectedRedoOrder = ['op-1', 'op-2', 'op-3'];
    for (const [idx, expectedOp] of expectedRedoOrder.entries()) {
      const { redoTarget } = selectReplayableAtlasHistoryTargets(ws);
      expect(redoTarget?.undoOf).toBe(expectedOp);
      const res = redoAtlasCommand(ws, redoTarget!.undoOf!, {
        operationId: `r-${idx}`,
        projectId: ws.projectId,
        baseRevision: ws.revision,
        actor,
      });
      expect(res.receipt.status).toBe('applied');
      ws = res.workspace;
    }
    expect(selectReplayableAtlasHistoryTargets(ws).redoTarget).toBeUndefined();
    expect(ws.objects.hall?.title).toBe('Hall 2');
    expect(ws.objects.kitchen?.title).toBe('Kitchen 1');

    // Repeated Undo <-> Redo cycles (3 full loops)
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      const beforeUndo = selectReplayableAtlasHistoryTargets(ws);
      expect(beforeUndo.undoTarget).toBeDefined();
      const u = undoAtlasCommand(ws, beforeUndo.undoTarget!.operationId, {
        operationId: `u-cyc-${cycle}`,
        projectId: ws.projectId,
        baseRevision: ws.revision,
        actor,
      });
      expect(u.receipt.status).toBe('applied');
      ws = u.workspace;
      expect(ws.objects.hall?.title).toBe('Hall 1');

      const beforeRedo = selectReplayableAtlasHistoryTargets(ws);
      expect(beforeRedo.redoTarget?.undoOf).toBeDefined();
      const r = redoAtlasCommand(ws, beforeRedo.redoTarget!.undoOf!, {
        operationId: `r-cyc-${cycle}`,
        projectId: ws.projectId,
        baseRevision: ws.revision,
        actor,
      });
      expect(r.receipt.status).toBe('applied');
      ws = r.workspace;
      expect(ws.objects.hall?.title).toBe('Hall 2');
    }
  });

  it('disables mounted AtlasWorkspace Redo button immediately after Undo + disjoint edit, and supports repeated Undo <-> Redo clicks', async () => {
    const project = {
      projectId: '10399',
      path: '/private/atlas-linear-b3',
      name: 'Linear Atlas B3',
      type: 'novel' as const,
    };
    const canvasDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')!;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: () => null,
    });
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    useAppStore.setState({ currentProject: null } as never);
    useAppStore.setState({
      currentProject: project,
      resolvedLocale: 'en-US',
      openFiles: [],
      activeFilePath: null,
      mainView: 'page',
      activePage: 'world_map',
      worldMapTarget: null,
    } as never);

    try {
      const chain = sharedUiChain(sharedUiWorkspace(project.projectId));
      const session = {
        sessionId: 'slot-linear-b3',
        projectId: project.projectId,
        projectPath: project.path,
        actorId: 'author-b3',
      };
      const selected = {
        selectionId: 'sel',
        contextRevision: 'rev',
        scope: { projectId: project.projectId },
      };
      const read: AtlasWorkspaceApi['read'] = async () => ({
        session,
        workspace: await chain.repository.read(project.projectId),
        sourceRevision: 'src-rev',
      });
      const qualifiedRead = async <K extends CollectionName>(
        input: AtlasSelectedCall & { collection: K; limit?: number; cursor?: string },
      ): Promise<AtlasQualifiedPage<K>> => {
        const q: { [C in CollectionName]: Record<string, Workspace[C][string]> } = structuredClone(
          sharedUiWorkspace(project.projectId),
        );
        return {
          selected,
          page: {
            revision: 0,
            evaluatedScope: selected.scope,
            items: input.collection === 'maps' ? Object.values(q[input.collection]) : [],
            completeness: 'complete',
            diagnostics: [],
            sourceVersions: [],
          },
        };
      };
      const api: AtlasWorkspaceApi = {
        open: vi.fn<AtlasWorkspaceApi['open']>(async () =>
          read({ projectPath: project.path, sessionId: session.sessionId }),
        ),
        read: vi.fn<AtlasWorkspaceApi['read']>(read),
        execute: vi.fn<AtlasWorkspaceApi['execute']>(async (input) => {
          const req = input.request;
          const outcome: EditorDelivery =
            req.kind === 'edit'
              ? await chain.port.edit(req.command, new AbortController().signal)
              : {
                  status: 'settled',
                  delivery: await chain.service[req.kind](
                    req.targetOperationId,
                    req.identity,
                    new AbortController().signal,
                  ),
                };
          if (outcome.status !== 'settled') return outcome;
          const delivery: AtlasAuthorDelivery = {
            ...outcome,
            native: { conversationId: 'conv', occurrenceKey: 'occ' },
          };
          return delivery;
        }),
        reconcile: vi.fn(async () => ({ status: 'not-found' as const })),
        sourceNavigation: vi.fn(async () => ({
          status: 'unavailable' as const,
          reason: 'source-missing' as const,
        })),
        generate: async () => {
          throw new Error('unused');
        },
        adoptGeneration: async () => {
          throw new Error('unused');
        },
        query: async () => ({}),
        sceneReadback: async () => {
          throw new Error('unused');
        },
        bindingTargets: async () => ({
          sourceRevision: 's',
          mapRevision: 0,
          completeness: 'complete',
          items: [],
        }),
        resolveEntry: async (input) => ({
          requestId: input.requestId,
          target: input.target,
          sourceRevision: 's',
          mapRevision: 0,
          status: 'unmapped',
          matches: [],
        }),
        contextOptions: async () => ({
          projectId: project.projectId,
          sourceRevision: 's',
          mapRevision: 0,
          optionsRevision: 'o',
          horizons: [{ id: 'whole', kind: 'whole-book-author-plan' }],
          times: [{ id: 'unknown', kind: 'unknown', reason: 'none' }],
          viewpoints: [{ id: 'reader', kind: 'reader' }],
          completeness: 'complete',
          diagnostics: [],
          sourceVersions: [],
        }),
        selectContext: async () => selected,
        readQualified: qualifiedRead,
        queryQualified: async () => ({ selected, value: {} }),
        sceneQualified: async () => ({
          selected,
          scene: {
            revision: 0,
            mapRevision: 0,
            evaluatedScope: selected.scope,
            items: [],
            passages: [],
            unknowns: [],
            usedRefs: [],
            characterKnowledge: 'qualified',
            completeness: 'complete',
            diagnostics: [],
            sourceVersions: [],
          },
          beliefFields: [],
        }),
        saveArchive: async () => ({ status: 'cancelled' }),
        savePng: async () => ({ status: 'cancelled' }),
        openArchive: async () => ({ status: 'cancelled' }),
        chooseBaseImage: async () => ({ status: 'cancelled' }),
        readPreviewImage: async () => {
          throw new Error('unused');
        },
        readManagedImage: async () => {
          throw new Error('unused');
        },
        discardPreview: async () => {},
        cancel: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      };
      const onToolEvent: ClosureDesktopApi['onToolEvent'] = () => () => {};
      Object.defineProperty(window, 'closureDesktop', {
        configurable: true,
        value: { atlas: api, agent: { onToolEvent } },
      });

      render(
        <ClosureFluentProvider>
          <AtlasWorkspace />
        </ClosureFluentProvider>,
      );

      const saveBasicsLabel = translate('en-US', 'atlasDetail.overview.saveBasics');
      const objects = await screen.findByRole('group', { name: 'Objects' });

      // Edit Hall -> Hall V1 (r1)
      fireEvent.click(within(objects).getByRole('button', { name: /^Hall ·/ }));
      const hallInput = screen
        .getAllByLabelText('Place name')
        .find((el) => el instanceof HTMLInputElement && el.value === 'Hall') as HTMLInputElement;
      fireEvent.change(hallInput, { target: { value: 'Hall V1' } });
      fireEvent.click(screen.getByRole('button', { name: saveBasicsLabel }));
      await waitFor(() =>
        expect(document.querySelector('.atlas-footer')?.textContent).toContain('r1'),
      );

      // Cycle 1: Undo (r2) -> Redo (r3)
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      await waitFor(() =>
        expect(document.querySelector('.atlas-footer')?.textContent).toContain('r2'),
      );
      expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled();

      fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
      await waitFor(() =>
        expect(document.querySelector('.atlas-footer')?.textContent).toContain('r3'),
      );
      expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();

      // Cycle 2: Undo (r4) -> Disjoint edit on Kitchen (r5) -> Redo MUST become disabled immediately!
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      await waitFor(() =>
        expect(document.querySelector('.atlas-footer')?.textContent).toContain('r4'),
      );
      expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled();

      fireEvent.click(within(objects).getByRole('button', { name: /^Kitchen ·/ }));
      const kitchenInput = screen
        .getAllByLabelText('Place name')
        .find((el) => el instanceof HTMLInputElement && el.value === 'Kitchen') as HTMLInputElement;
      fireEvent.change(kitchenInput, { target: { value: 'Kitchen V1' } });
      fireEvent.click(screen.getByRole('button', { name: saveBasicsLabel }));
      await waitFor(() =>
        expect(document.querySelector('.atlas-footer')?.textContent).toContain('r5'),
      );

      expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    } finally {
      cleanup();
      await act(async () => {});
      vi.unstubAllGlobals();
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', canvasDesc);
    }
  });
});
