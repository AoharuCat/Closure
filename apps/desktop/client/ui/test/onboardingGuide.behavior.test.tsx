import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ONBOARDING_V2_VERSION,
  ONBOARDING_V3_VERSION,
  appHelpDocumentSchema,
  type ModelConfig,
  type ObservabilityCommand,
  type ObservabilityCommandResult,
  type ObservabilitySnapshot,
  type UserPreferencesConfig,
} from '@closure/shared-contracts';
import { GuideHub } from '../src/features/onboarding/GuideHub';
import { navigateGuideRoute } from '../src/features/onboarding/navigation';
import { CommandPalette } from '../src/features/command-palette/CommandPalette';
import { ObservabilityNoticeBar } from '../src/features/observability/ObservabilityNoticeBar';
import { TopBar } from '../src/features/top-bar/TopBar';
import { useTourStore } from '../src/features/tour/tourStore';
import {
  onOnboardingAction,
  openShowcaseSandbox,
  resetShowcaseSandbox,
  closeShowcaseSandbox,
  type OnboardingBridgeAction,
} from '../src/shared/api/onboarding';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { LOCALE_REGISTRY, translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhGuideRaw from '../src/shared/i18n/zh-CN/guide.yaml?raw';
import enGuideRaw from '../src/shared/i18n/en-US/guide.yaml?raw';

const guideDocuments = {
  'en-US': appHelpDocumentSchema.parse((loadYamlDocument(enGuideRaw) as { guide?: unknown }).guide),
  'zh-CN': appHelpDocumentSchema.parse((loadYamlDocument(zhGuideRaw) as { guide?: unknown }).guide),
};
function guideCatalogue(locale: string) {
  return locale === 'zh-CN' ? guideDocuments['zh-CN'] : guideDocuments['en-US'];
}
import {
  __resetAgyBridgeStoreForTest,
  useAgyBridgeStore,
} from '../src/shared/store/agyBridgeStore';

const onboardingStageCssRaw = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../src/features/onboarding/OnboardingStage.css',
  ),
  'utf8',
);
import { useAppStore } from '../src/shared/store/appStore';
import { embeddingStatus } from './localEmbeddingFixtures';

let disk: UserPreferencesConfig;
const command = vi.fn();

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return prefix ? [prefix] : [];
  }
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  useTourStore.setState({ active: false, stepIndex: 0, busy: false, sandboxReplayData: null });
  disk = { theme: 'system', locale: 'en-US', preferencesPresence: 'absent' };
  command.mockClear();

  Object.assign(window, {
    closureDesktop: {
      settings: {
        loadUserPreferences: vi.fn(async () => structuredClone(disk)),
        saveUserPreferences: vi.fn(async (value: UserPreferencesConfig) => {
          const merged: UserPreferencesConfig = structuredClone(value);
          if (!Object.hasOwn(value, 'budgetSoftCny') && disk.budgetSoftCny !== undefined) {
            merged.budgetSoftCny = disk.budgetSoftCny;
          }
          if (!Object.hasOwn(value, 'budgetHardCny') && disk.budgetHardCny !== undefined) {
            merged.budgetHardCny = disk.budgetHardCny;
          }
          disk = merged;
        }),
        loadModelConfig: vi.fn(async () => ({ keys: [] })),
        loadResearchConfig: vi.fn(async () => ({
          docParserV2: {
            mode: 'local',
            readiness: 'local-runtime-not-ready',
            local: { tier: 'pipeline' },
            online: { modelVersion: 'vlm' },
          },
        })),
        listImportedFonts: vi.fn(async () => []),
      },
      models: {
        discoverCliProvider: vi.fn(
          async (input: { protocol: 'antigravity-cli' | 'claude-code-cli' }) => ({
            protocol: input.protocol,
            status: 'not-installed' as const,
            checkedAt: 0,
            models: [],
          }),
        ),
        getChatGPTSnapshot: vi.fn(async () => ({
          ok: true,
          snapshot: {
            connections: [],
            planNoticeRequired: true,
            catalog: { status: 'idle', models: [] },
          },
        })),
      },
      project: { listRegisteredProjects: vi.fn(async () => []) },
      localMl: {
        embeddingRead: vi.fn(async () => embeddingStatus({ backend: 'local' })),
        embeddingCommand: command,
        embeddingOnChanged: vi.fn(() => () => {}),
        rerankerRead: vi.fn(async () => ({
          state: 'missing',
          model: null,
          revision: null,
          runtimeAvailable: null,
          files: 'missing',
          offline: false,
          operationId: null,
        })),
        rerankerCommand: command,
        rerankerOnChanged: vi.fn(() => vi.fn()),
        llamaGetStatus: vi.fn(async () => ({
          state: 'missing',
          modelId: 'h2o',
          displayName: 'H2O-4B',
          quantization: 'Q4_K_M',
          keyId: 'local-decision',
          serverAvailable: true,
          weightsPresent: false,
          operationId: null,
          boundAsDefaultDecision: false,
          boundAsClassifier: false,
          boundAsEvaluator: false,
        })),
        llamaOnProgress: vi.fn(() => vi.fn()),
      },
      imageStudio: { readTargets: vi.fn(async () => []), request: command },
      system: {
        openShowcaseSandbox: vi.fn(async () => ({
          projectId: '00000',
          name: '魔法少女米浴',
          path: 'C:/temp/showcase/magical-girl-rice-shower',
          type: 'novel' as const,
        })),
        resetShowcaseSandbox: vi.fn(async () => ({
          projectId: '00000',
          name: '魔法少女米浴',
          path: 'C:/temp/showcase/magical-girl-rice-shower',
          type: 'novel' as const,
        })),
        closeShowcaseSandbox: vi.fn(async () => undefined),
      },
    },
  });

  useAppStore.setState({
    resolvedLocale: 'en-US',
    locale: 'en-US',
    theme: 'system',
    themePalette: 'sakura',
    readingFontScale: 1,
    interfaceScale: 1,
    modelConfig: { keys: [] },
    guideOpen: false,
    onboardingModalMode: 'full',
    guideSection: 'preferences',
    onboarding: {
      contentVersion: ONBOARDING_V3_VERSION,
      status: 'completed',
      sections: {},
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    },
    preferencesPresence: 'absent',
    preferencesReadState: 'available',
    settingsDialogOpen: false,
    aboutDialogOpen: false,
    newProjectDialogOpen: false,
    paletteOpen: false,
    currentProject: null,
    observabilitySnapshot: null,
  });
});

afterEach(() => {
  delete document.documentElement.dataset.motion;
  cleanup();
});

describe('Compact Onboarding v3 centered modal (full 4-step & one-time whats-new)', () => {
  it('auto-opens full 4-step compact modal for brand-new users, suppresses ObservabilityNoticeBar stacking, and never reopens once skipped', async () => {
    const obsSnapshot: ObservabilitySnapshot = {
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 0 },
      policyVersion: 1,
      noticeRequired: true,
      connection: 'ready',
      incidents: [],
      uploads: [],
      stagedAttachments: [],
      localFault: null,
    };
    document.documentElement.dataset.motion = 'reduced';

    useAppStore.setState({
      guideOpen: false,
      onboarding: undefined,
      preferencesPresence: 'absent',
      observabilitySnapshot: obsSnapshot,
    });

    const { unmount } = render(
      <ClosureFluentProvider>
        <ObservabilityNoticeBar />
        <GuideHub />
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(useAppStore.getState().guideOpen).toBe(true));
    expect(useAppStore.getState().onboardingModalMode).toBe('full');

    const dialog = await screen.findByRole('dialog', { name: 'Setup Guide · 1/4' });
    expect(dialog.className).toContain('closure-global-dialog');
    expect(dialog.className).toContain('closure-onboarding-modal');
    expect(dialog.className).not.toContain('closure-acrylic');
    // Soft translucent backdrop lets the real app peek through behind the centered modal
    expect(document.querySelector('.closure-onboarding-backdrop')).not.toBeNull();
    // ObservabilityNoticeBar must not stack while guide is open
    expect(screen.queryByRole('region', { name: /Anonymous basic statistics/i })).toBeNull();

    // Skipping persists v3 dismissed + whatsNewSeenVersion so neither full nor whats-new pops again
    fireEvent.click(screen.getByTestId('onboarding-skip-btn'));
    await waitFor(() =>
      expect(disk.onboarding).toMatchObject({
        contentVersion: ONBOARDING_V3_VERSION,
        status: 'dismissed',
        wizardStep: 1,
        whatsNewSeenVersion: ONBOARDING_V3_VERSION,
      }),
    );
    expect(useAppStore.getState().guideOpen).toBe(false);
    unmount();

    // Subsequent launch must NOT auto-open
    render(
      <ClosureFluentProvider>
        <GuideHub />
      </ClosureFluentProvider>,
    );
    expect(useAppStore.getState().guideOpen).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('auto-opens one-time whats-new feature showcase for upgraded legacy users without overwriting legacy preferences or budgets', async () => {
    document.documentElement.dataset.motion = 'reduced';
    const legacyOnboarding = {
      contentVersion: ONBOARDING_V2_VERSION,
      status: 'completed' as const,
      sections: { preferences: 'seen' as const },
      wizardStep: 4,
      tourStatus: 'completed' as const,
      tourStep: 5,
    };
    disk = {
      theme: 'dark',
      themePalette: 'skyline',
      locale: 'zh-CN',
      budgetSoftCny: 80,
      budgetHardCny: 200,
      onboarding: legacyOnboarding,
      preferencesPresence: 'present',
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      locale: 'zh-CN',
      theme: 'dark',
      themePalette: 'skyline',
      guideOpen: false,
      onboarding: legacyOnboarding,
      preferencesPresence: 'present',
    });

    const { unmount } = render(
      <ClosureFluentProvider>
        <GuideHub />
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(useAppStore.getState().guideOpen).toBe(true));
    expect(useAppStore.getState().onboardingModalMode).toBe('whats-new');

    await screen.findByRole('dialog', { name: 'Closure 0.5.0 · 全功能速览' });
    expect(screen.getByTestId('onboarding-whats-new-preserved').textContent).toContain(
      '已完整保留你的全部设置与模型配置',
    );

    // Dismissing whats-new merges ONLY whatsNewSeenVersion and preserves every legacy field
    fireEvent.click(screen.getByTestId('onboarding-whats-new-dismiss-btn'));
    await waitFor(() => expect(useAppStore.getState().guideOpen).toBe(false));
    expect(disk.onboarding).toEqual({
      ...legacyOnboarding,
      whatsNewSeenVersion: ONBOARDING_V3_VERSION,
    });
    expect(disk.theme).toBe('dark');
    expect(disk.themePalette).toBe('skyline');
    expect(disk.budgetSoftCny).toBe(80);
    expect(disk.budgetHardCny).toBe(200);
    unmount();

    // Next boot never auto-opens again
    render(
      <ClosureFluentProvider>
        <GuideHub />
      </ClosureFluentProvider>,
    );
    expect(useAppStore.getState().guideOpen).toBe(false);

    // Manual reopen of whats-new allows switching into full wizard cleanly
    act(() => {
      useAppStore.getState().openWhatsNewGuide();
    });
    await screen.findByRole('dialog', { name: 'Closure 0.5.0 · 全功能速览' });
    fireEvent.click(screen.getByTestId('onboarding-reopen-full-btn'));
    await screen.findByRole('dialog', { name: '新手引导 · 1/4' });
    expect(useAppStore.getState().onboardingModalMode).toBe('full');
  });

  it('reopens cleanly from CommandPalette after exit animation with accessible focus', async () => {
    const previousAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
    const paletteExits: Array<() => void> = [];
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value(this: HTMLElement) {
        const animation = {
          playState: 'running',
          onfinish: null as (() => void) | null,
          oncancel: null as (() => void) | null,
          finish() {
            this.playState = 'finished';
            this.onfinish?.();
          },
          cancel() {
            this.playState = 'idle';
            this.oncancel?.();
          },
          pause() {},
          play() {},
          reverse() {},
          persist() {},
        };
        if (this.classList.contains('cmd-palette') && !useAppStore.getState().paletteOpen) {
          paletteExits.push(() => animation.finish());
        } else {
          queueMicrotask(() => animation.finish());
        }
        return animation as unknown as Animation;
      },
    });
    const bodyRect = vi
      .spyOn(document.body, 'getBoundingClientRect')
      .mockReturnValue(DOMRect.fromRect({ width: 1280, height: 900 }));
    const offsetParent = vi
      .spyOn(HTMLElement.prototype, 'offsetParent', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
      });
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    useAppStore.setState({
      guideOpen: false,
      paletteOpen: false,
      paletteMode: 'commands',
      animationEffects: true,
    });
    const user = userEvent.setup();

    try {
      render(
        <ClosureFluentProvider>
          <button type="button" onClick={() => useAppStore.getState().openPalette()}>
            Open commands
          </button>
          <GuideHub />
          <CommandPalette />
        </ClosureFluentProvider>,
      );

      const background = screen.getByRole('button', { name: 'Open commands' });
      await user.click(background);
      const input = await screen.findByRole('combobox');
      const guideCommand = translate('en-US', 'guide.v2.reopenWizard');
      await user.type(input, guideCommand);
      await screen.findByRole('option', { name: guideCommand });
      await user.keyboard('{Enter}');

      expect(paletteExits.length).toBeGreaterThan(0);
      await act(async () => {
        for (const finish of paletteExits) finish();
      });

      const dialog = await screen.findByRole('dialog', { name: 'Setup Guide · 1/4' });
      // CommandPalette synchronously clears its own background aria-hidden on unmount before
      // GuideHub opens; wait for GuideHub's own Tabster modalizer (250ms) to hide the background.
      await waitFor(() => {
        expect(dialog).not.toHaveAttribute('aria-hidden', 'true');
        expect(background.closest('[aria-hidden="true"]')).not.toBeNull();
      });
    } finally {
      bodyRect.mockRestore();
      offsetParent.mockRestore();
      vi.unstubAllGlobals();
      if (previousAnimate) Object.defineProperty(HTMLElement.prototype, 'animate', previousAnimate);
      else delete (HTMLElement.prototype as { animate?: unknown }).animate;
    }
  });

  it('Step 1 applies live lighting, 3 palettes, 2x2 persona with roving focus, purifier badge & privacy ack on Continue', async () => {
    document.documentElement.dataset.motion = 'reduced';
    let obsSnapshot: ObservabilitySnapshot = {
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 0 },
      policyVersion: 1,
      noticeRequired: true,
      connection: 'ready',
      incidents: [],
      uploads: [],
      stagedAttachments: [],
      localFault: null,
    };
    const obsCalls: ObservabilityCommand[] = [];
    (window.closureDesktop as Record<string, unknown>).observability = {
      read: vi.fn(async () => obsSnapshot),
      command: vi.fn(async (cmd: ObservabilityCommand): Promise<ObservabilityCommandResult> => {
        obsCalls.push(cmd);
        if (cmd.type === 'set-preferences') {
          obsSnapshot = {
            ...obsSnapshot,
            preferences: {
              ...obsSnapshot.preferences,
              ...(cmd.basicEnabled !== undefined ? { basicEnabled: cmd.basicEnabled } : {}),
            },
          };
        } else if (cmd.type === 'acknowledge-notice') {
          obsSnapshot = { ...obsSnapshot, noticeRequired: false };
        }
        return { ok: true, snapshot: obsSnapshot };
      }),
      onChanged: vi.fn(() => () => {}),
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      locale: 'zh-CN',
      theme: 'light',
      themePalette: 'sakura',
      guideOpen: true,
      onboardingModalMode: 'full',
      onboarding: undefined,
      observabilitySnapshot: obsSnapshot,
    });

    render(
      <ClosureFluentProvider>
        <GuideHub />
      </ClosureFluentProvider>,
    );

    await screen.findByRole('dialog', { name: '新手引导 · 1/4' });
    expect(screen.getByTestId('onboarding-purifier-badge').textContent).toContain(
      '仅限右侧聊天 · 正文 0 串味',
    );

    // Localized default badge in zh-CN
    const closureRadio = screen.getByRole('radio', { name: /可露希尔工程师/ });
    expect(within(closureRadio).getByText('默认')).toBeTruthy();

    // Roving focus in lighting radiogroup
    const lightRadio = screen.getByRole('radio', { name: '浅色' });
    const darkRadio = screen.getByRole('radio', { name: '深色' });
    expect(lightRadio).toHaveAttribute('tabindex', '0');
    expect(darkRadio).toHaveAttribute('tabindex', '-1');
    lightRadio.focus();
    fireEvent.keyDown(lightRadio, { key: 'ArrowRight' });
    expect(useAppStore.getState().theme).toBe('dark');

    // Switch palette from sakura to skyline (晴空)
    fireEvent.click(screen.getByRole('radio', { name: '晴空' }));
    expect(useAppStore.getState().themePalette).toBe('skyline');

    // Switch persona to neko_liuli
    fireEvent.click(screen.getByRole('radio', { name: /猫娘琉璃幻梦/ }));
    await waitFor(() =>
      expect(useAppStore.getState().globalLeaderPersona.presetId).toBe('neko_liuli'),
    );

    // Toggle anonymous basic statistics switch off
    const basicSwitch = screen.getByRole('switch', { name: /匿名基础运行统计/ });
    fireEvent.click(basicSwitch);
    await waitFor(() =>
      expect(obsCalls).toContainEqual({ type: 'set-preferences', basicEnabled: false }),
    );

    // Advancing past Step 1 acknowledges privacy notice and persists v3 in-progress step 2
    fireEvent.click(screen.getByTestId('onboarding-next-btn'));
    await waitFor(() =>
      expect(obsCalls).toContainEqual({ type: 'acknowledge-notice', policyVersion: 1 }),
    );
    await waitFor(() =>
      expect(disk.onboarding).toMatchObject({
        contentVersion: ONBOARDING_V3_VERSION,
        status: 'in-progress',
        wizardStep: 2,
      }),
    );
  });

  it('Step 2 detects live model status, jumps to Model Settings ProviderDetail, refreshes on return, and allows skipping model connect', async () => {
    document.documentElement.dataset.motion = 'reduced';
    const bodyRect = vi
      .spyOn(document.body, 'getBoundingClientRect')
      .mockReturnValue(DOMRect.fromRect({ width: 1280, height: 900 }));
    const offsetParent = vi
      .spyOn(HTMLElement.prototype, 'offsetParent', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
      });

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      locale: 'zh-CN',
      guideOpen: true,
      onboardingModalMode: 'full',
      guideSection: 'connections',
      onboarding: {
        contentVersion: ONBOARDING_V3_VERSION,
        status: 'in-progress',
        sections: {},
        wizardStep: 2,
      },
    });

    try {
      render(
        <ClosureFluentProvider>
          <TopBar />
          <GuideHub />
        </ClosureFluentProvider>,
      );

      await screen.findByRole('dialog', { name: '新手引导 · 2/4' });
      expect(screen.getByTestId('onboarding-model-readiness').textContent).toContain(
        '离线编辑与示范书可直接用',
      );
      expect(screen.getByTestId('onboarding-skip-model-btn')).toBeTruthy();
      expect(screen.queryByTestId('onboarding-codex-retired-notice')).toBeNull();

      // Simulate saving an API key + retained legacy codex in SettingsDialog
      const updatedConfig: ModelConfig = {
        keys: [
          {
            id: 'deepseek-key',
            name: 'DeepSeek',
            protocol: 'openai-compatible',
            models: [
              { id: 'deepseek-chat', alias: 'DeepSeek Chat', capability: 'text', enabled: true },
            ],
          },
          {
            id: 'saved-codex',
            name: 'Saved Codex',
            protocol: 'codex-cli',
            models: [
              { id: 'old-writing', alias: 'Old writing', capability: 'text', enabled: true },
            ],
          },
        ],
      };
      vi.mocked(window.closureDesktop!.settings.loadModelConfig).mockResolvedValue(updatedConfig);

      // Click Antigravity direct button -> opens Model Settings directly in ProviderDetail
      const agyBtn = document.querySelector<HTMLElement>('[data-provider-card="antigravity"]')!;
      fireEvent.click(agyBtn);
      const settingsDialog = await screen.findByRole('dialog', { name: '设置' });
      await waitFor(() =>
        expect(settingsDialog.querySelector('.provider-breadcrumb__root')).not.toBeNull(),
      );
      expect(useAppStore.getState().guideOpen).toBe(true);

      // Closing SettingsDialog returns to Step 2 and refreshes readiness to green ready state
      const closeBtn = await within(settingsDialog).findByRole('button', {
        name: translate('zh-CN', 'settings.close'),
      });
      fireEvent.click(closeBtn);
      await waitFor(() => expect(useAppStore.getState().settingsDialogOpen).toBe(false));
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      });

      await screen.findByRole('dialog', { name: '新手引导 · 2/4' });
      await waitFor(() =>
        expect(screen.getByTestId('onboarding-model-readiness').textContent).toContain('已就绪'),
      );
      expect(screen.getByTestId('onboarding-codex-retired-notice')).toBeTruthy();

      // Clicking Next advances to Step 3 Full Feature Showcase
      fireEvent.click(screen.getByTestId('onboarding-next-btn'));
      await screen.findByRole('dialog', { name: '新手引导 · 3/4' });
    } finally {
      bodyRect.mockRestore();
      offsetParent.mockRestore();
    }
  });

  it('Step 3 switches across all 4 full-suite feature tabs covering core legacy and Wave 6-12 capabilities without forms', async () => {
    document.documentElement.dataset.motion = 'reduced';
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      locale: 'zh-CN',
      guideOpen: true,
      onboardingModalMode: 'full',
      guideSection: 'resources',
      onboarding: {
        contentVersion: ONBOARDING_V3_VERSION,
        status: 'in-progress',
        sections: {},
        wizardStep: 3,
      },
    });

    render(
      <ClosureFluentProvider>
        <GuideHub />
      </ClosureFluentProvider>,
    );

    const dialog = await screen.findByRole('dialog', { name: '新手引导 · 3/4' });
    // No textboxes/inputs forced on Step 3
    expect(within(dialog).queryAllByRole('textbox')).toHaveLength(0);

    // Tab 1: Workbench & Writing (default)
    expect(within(dialog).getByText(/14 维审校/)).toBeTruthy();
    expect(
      within(dialog).getByText(/39 篇官方手艺指南（10 语 390 篇）与 19 项自动调用技能/),
    ).toBeTruthy();

    // Tab 2: World & Plot
    fireEvent.click(within(dialog).getByRole('tab', { name: '设定与推演' }));
    expect(within(dialog).getByText(/AuthorLock/)).toBeTruthy();
    expect(within(dialog).getByText(/世界图册 Atlas 与世界模拟 V2/)).toBeTruthy();

    // Tab 3: Research & Modes
    fireEvent.click(within(dialog).getByRole('tab', { name: '研创与增强' }));
    expect(within(dialog).getByText(/多模型议会与真多开深度推演/)).toBeTruthy();
    expect(within(dialog).getByText(/酒馆预设兼容与分轨生成/)).toBeTruthy();

    // Tab 4: Studio & Safety
    fireEvent.click(within(dialog).getByRole('tab', { name: '视觉与保障' }));
    expect(within(dialog).getByText(/原生视觉工坊与智能视觉导演/)).toBeTruthy();
    expect(within(dialog).getByText(/EPUB 3 \/ DOCX \/ PDF \/ Markdown/)).toBeTruthy();
    expect(within(dialog).getByText(/安全删除（删除前全关联引用扫描）/)).toBeTruthy();
    expect(within(dialog).getByText(/轻量本地 AI 栈与透明用量账本/)).toBeTruthy();
  });

  it('Step 4 awaits openShowcaseAndStartTour() with loading state before closing, preserves modal on failure, and supports Create Project & Browse Shelf', async () => {
    document.documentElement.dataset.motion = 'reduced';
    const receivedActions: OnboardingBridgeAction[] = [];
    const unsubscribe = onOnboardingAction((action) => receivedActions.push(action));

    let resolveLaunch: ((ok: boolean) => void) | null = null;
    const launchSpy = vi.spyOn(useTourStore.getState(), 'openShowcaseAndStartTour');

    try {
      useAppStore.setState({
        guideOpen: true,
        onboardingModalMode: 'full',
        guideSection: 'features',
        onboarding: {
          contentVersion: ONBOARDING_V3_VERSION,
          status: 'in-progress',
          sections: {},
          wizardStep: 4,
        },
      });

      render(
        <ClosureFluentProvider>
          <GuideHub />
        </ClosureFluentProvider>,
      );

      await screen.findByRole('dialog', { name: 'Setup Guide · 4/4' });

      // 1. Failing showcase open keeps modal open, surfaces inline error, and NEVER prematurely persists completion
      const saveSpy = vi.mocked(window.closureDesktop!.settings.saveUserPreferences);
      saveSpy.mockClear();
      launchSpy.mockResolvedValueOnce(false);
      fireEvent.click(screen.getByTestId('onboarding-cta-showcase-tour'));
      await screen.findByTestId('onboarding-launch-error');
      expect(useAppStore.getState().guideOpen).toBe(true);
      expect(saveSpy).not.toHaveBeenCalled();
      expect(disk.onboarding).toBeUndefined();
      expect(useAppStore.getState().onboarding?.status).toBe('in-progress');

      // 2. Async pending showcase open shows loading label & keeps modal open without persisting until resolved
      launchSpy.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveLaunch = resolve;
          }),
      );
      fireEvent.click(screen.getByTestId('onboarding-cta-showcase-tour'));
      await waitFor(() =>
        expect(screen.getByTestId('onboarding-cta-showcase-tour').textContent).toContain(
          'Opening demo book',
        ),
      );
      expect(useAppStore.getState().guideOpen).toBe(true);
      expect(saveSpy).not.toHaveBeenCalled();

      await act(async () => {
        resolveLaunch?.(true);
      });
      await waitFor(() => expect(useAppStore.getState().guideOpen).toBe(false));
      expect(disk.onboarding).toMatchObject({
        contentVersion: ONBOARDING_V3_VERSION,
        status: 'completed',
        wizardStep: 4,
        whatsNewSeenVersion: ONBOARDING_V3_VERSION,
      });

      // 3. Secondary Create Project CTA closes modal and opens NewProjectDialog
      act(() => {
        useAppStore.setState({
          guideOpen: true,
          onboardingModalMode: 'full',
          guideSection: 'features',
        });
      });
      await screen.findByRole('dialog', { name: 'Setup Guide · 4/4' });
      fireEvent.click(screen.getByTestId('onboarding-cta-new-project'));
      await waitFor(() => expect(useAppStore.getState().guideOpen).toBe(false));
      expect(useAppStore.getState().newProjectDialogOpen).toBe(true);
      expect(receivedActions).toContainEqual({ type: 'open-new-project' });

      // 4. Browse shelf light link completes and closes cleanly without launching project dialog
      act(() => {
        useAppStore.setState({
          newProjectDialogOpen: false,
          guideOpen: true,
          onboardingModalMode: 'full',
          guideSection: 'features',
        });
      });
      await screen.findByRole('dialog', { name: 'Setup Guide · 4/4' });
      fireEvent.click(screen.getByTestId('onboarding-browse-shelf-btn'));
      await waitFor(() => expect(useAppStore.getState().guideOpen).toBe(false));
      expect(useAppStore.getState().newProjectDialogOpen).toBe(false);
    } finally {
      launchSpy.mockRestore();
      unsubscribe();
    }
  });

  it('hides Onboarding modal while CommandPalette is open and keeps Step 2 CLI status strictly aligned with real binary discovery', async () => {
    document.documentElement.dataset.motion = 'reduced';
    // Even if MCP bridge consent is 'ok' and models.yaml has a saved antigravity-cli entry,
    // an isolated PATH where discoverCliProvider reports 'not-installed' MUST NOT show ready.
    useAgyBridgeStore.getState().setStatus({ state: 'ok', conflicts: [], copyRootPath: 'C:/agy' });
    const savedCliConfig: ModelConfig = {
      keys: [
        {
          id: 'saved-agy',
          name: 'Antigravity CLI',
          protocol: 'antigravity-cli',
          models: [
            { id: 'gemini-4-neon-high', alias: 'Neon High', capability: 'text', enabled: true },
          ],
        },
      ],
    };
    vi.mocked(window.closureDesktop!.settings.loadModelConfig).mockResolvedValue(savedCliConfig);
    const discoverMock = vi.mocked(window.closureDesktop!.models.discoverCliProvider!);
    discoverMock.mockImplementation(async (input) => ({
      protocol: input.protocol,
      status: 'not-installed',
      checkedAt: 1000,
      models: [],
    }));

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      locale: 'zh-CN',
      modelConfig: savedCliConfig,
      guideOpen: true,
      onboardingModalMode: 'full',
      guideSection: 'connections',
      paletteOpen: false,
      onboarding: {
        contentVersion: ONBOARDING_V3_VERSION,
        status: 'in-progress',
        sections: {},
        wizardStep: 2,
      },
    });

    render(
      <ClosureFluentProvider>
        <GuideHub />
      </ClosureFluentProvider>,
    );

    const dialog = await screen.findByRole('dialog', { name: '新手引导 · 2/4' });
    await waitFor(() => expect(discoverMock).toHaveBeenCalledWith({ protocol: 'antigravity-cli' }));

    const readinessBanner = screen.getByTestId('onboarding-model-readiness');
    await waitFor(() => expect(readinessBanner.textContent).toContain('离线编辑与示范书可直接用'));
    expect(readinessBanner.textContent).not.toContain('已就绪：Antigravity CLI');
    const cliRow = dialog.querySelector<HTMLElement>('[data-channel-row="cli"]')!;
    expect(cliRow).toHaveAttribute('data-cli-ready', 'false');

    // Opening CommandPalette hides Onboarding modal mutually exclusively
    act(() => {
      useAppStore.setState({ paletteOpen: true });
    });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '新手引导 · 2/4' })).toBeNull(),
    );

    // Closing CommandPalette restores Onboarding modal
    act(() => {
      useAppStore.setState({ paletteOpen: false });
    });
    await screen.findByRole('dialog', { name: '新手引导 · 2/4' });

    // Once real CLI discovery reports 'ready', refreshing switches Step 2 to green ready state
    discoverMock.mockImplementation(async (input) =>
      input.protocol === 'antigravity-cli'
        ? {
            protocol: 'antigravity-cli',
            status: 'ready',
            executable: 'C:/agy/agy.cmd',
            checkedAt: 2000,
            models: [{ id: 'gemini-4-neon-high', name: 'Neon High', availability: 'available' }],
          }
        : {
            protocol: input.protocol,
            status: 'not-installed',
            checkedAt: 2000,
            models: [],
          },
    );
    fireEvent.click(screen.getByRole('button', { name: '刷新检测状态' }));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-model-readiness').textContent).toContain(
        '已就绪：Antigravity CLI',
      ),
    );
    expect(document.querySelector('[data-channel-row="cli"]')).toHaveAttribute(
      'data-cli-ready',
      'true',
    );
  });

  it('keeps modal open and surfaces error when saving progress fails, exposes sandbox wrappers cleanly, and routes guide entries', async () => {
    document.documentElement.dataset.motion = 'reduced';
    vi.mocked(window.closureDesktop!.settings.saveUserPreferences).mockRejectedValueOnce(
      new Error('disk-full'),
    );
    useAppStore.setState({
      guideOpen: true,
      onboardingModalMode: 'full',
      guideSection: 'features',
      onboarding: undefined,
    });

    render(
      <ClosureFluentProvider>
        <GuideHub />
      </ClosureFluentProvider>,
    );

    await screen.findByRole('dialog', { name: 'Setup Guide · 4/4' });
    fireEvent.click(screen.getByTestId('onboarding-browse-shelf-btn'));
    await screen.findByText(
      'Could not save progress. Please try again; your existing settings and capability states remain unchanged.',
    );
    expect(useAppStore.getState().guideOpen).toBe(true);

    // Sandbox wrappers attach isSandboxShowcase: true
    await expect(openShowcaseSandbox()).resolves.toMatchObject({
      projectId: '00000',
      name: '魔法少女米浴',
      isSandboxShowcase: true,
    });
    await expect(resetShowcaseSandbox()).resolves.toMatchObject({
      projectId: '00000',
      isSandboxShowcase: true,
    });
    await expect(closeShowcaseSandbox()).resolves.toBeUndefined();

    // Guide route locator navigates without fabricating permissions
    const actions = {
      openSettingsSection: vi.fn(),
      setActivePage: vi.fn(),
      setAgentPanelOpen: vi.fn(),
      closeGuide: vi.fn(),
    };
    navigateGuideRoute('settings:research:doc-parser', actions);
    expect(actions.openSettingsSection).toHaveBeenCalledWith('research', 'doc-parser');
    navigateGuideRoute('page:overview', actions);
    expect(actions.setActivePage).toHaveBeenCalledWith('overview');
    expect(actions.closeGuide).toHaveBeenCalledOnce();
  });

  it('enforces 1:1 bilingual guide.yaml key symmetry, zero raw keys, zero forbidden terms, and compact centered CSS bounds', () => {
    const en = guideCatalogue('en-US');
    const zh = guideCatalogue('zh-CN');
    expect(zh.contentVersion).toBe(en.contentVersion);
    expect(Object.keys(zh.entries)).toEqual(Object.keys(en.entries));

    const zhDoc = loadYamlDocument(zhGuideRaw) as { guide: Record<string, unknown> };
    const enDoc = loadYamlDocument(enGuideRaw) as { guide: Record<string, unknown> };
    const zhLeafKeys = collectLeafKeys(zhDoc.guide, 'guide');
    const enLeafKeys = collectLeafKeys(enDoc.guide, 'guide');
    expect(zhLeafKeys).toEqual(enLeafKeys);

    for (const locale of ['en-US', 'zh-CN']) {
      for (const key of enLeafKeys) {
        expect(translate(locale, key)).not.toBe(key);
      }
    }

    const forbiddenTerms = ['罗德岛', '本总工', '解除外审', '绕过安全审查', '绕过外审', '突破外审'];
    for (const forbidden of forbiddenTerms) {
      expect(zhGuideRaw).not.toContain(forbidden);
      expect(enGuideRaw).not.toContain(forbidden);
    }

    // Compact centered modal CSS contract (no legacy fullscreen stage or acrylic)
    expect(onboardingStageCssRaw).toContain('width: min(560px, calc(100vw - 32px))');
    expect(onboardingStageCssRaw).toContain('max-height: min(580px, calc(100dvh - 48px))');
    expect(onboardingStageCssRaw).not.toContain('width: 100vw');
    expect(onboardingStageCssRaw).not.toContain('height: 100dvh');
    expect(onboardingStageCssRaw).not.toContain('closure-acrylic');
  });

  it('header 10-locale menu exposes system + 10 native locales, switches to ja-JP/system, and closes on Escape without closing the dialog', async () => {
    document.documentElement.dataset.motion = 'reduced';
    (window.closureDesktop as Record<string, unknown>).system.getLocale = vi.fn(() => 'zh-CN');
    useAppStore.setState({
      resolvedLocale: 'en-US',
      locale: 'en-US',
      guideOpen: true,
      onboardingModalMode: 'full',
      guideSection: 'preferences',
      onboarding: undefined,
    });
    const user = userEvent.setup();

    render(
      <ClosureFluentProvider>
        <GuideHub />
      </ClosureFluentProvider>,
    );

    await screen.findByRole('dialog', { name: 'Setup Guide · 1/4' });
    const trigger = screen.getByTestId('onboarding-locale-trigger');
    expect(trigger.textContent).toContain('EN');
    expect(trigger).toHaveAttribute('title', 'English');

    // Open menu and verify system + 10 native locales
    await user.click(trigger);
    const items = await screen.findAllByRole('menuitemradio');
    expect(items).toHaveLength(11);
    expect(items[0].textContent).toBe('System (简体中文)');
    expect(items.slice(1).map((el) => el.textContent)).toEqual(
      LOCALE_REGISTRY.map((entry) => entry.nativeName),
    );
    expect(screen.getByRole('menuitemradio', { name: 'English' })).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Selecting ja-JP updates store locale & resolvedLocale and trigger shortLabel
    await user.click(screen.getByRole('menuitemradio', { name: '日本語' }));
    await waitFor(() => {
      expect(useAppStore.getState().locale).toBe('ja-JP');
      expect(useAppStore.getState().resolvedLocale).toBe('ja-JP');
    });
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-locale-trigger').textContent).toContain('日本語'),
    );
    expect(screen.getByTestId('onboarding-locale-trigger')).toHaveAttribute('title', '日本語');

    // Reopen menu and switch to system
    await user.click(screen.getByTestId('onboarding-locale-trigger'));
    const systemItem = await screen.findByRole('menuitemradio', {
      name: 'システムに従う（简体中文）',
    });
    await user.click(systemItem);
    await waitFor(() => {
      expect(useAppStore.getState().locale).toBe('system');
      expect(useAppStore.getState().resolvedLocale).toBe('zh-CN');
    });
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-locale-trigger').textContent).toContain('简中'),
    );
    expect(screen.getByTestId('onboarding-locale-trigger')).toHaveAttribute(
      'title',
      '跟随系统（简体中文）',
    );

    // Reopen menu and press Escape: menu closes while Onboarding dialog remains open
    await user.click(screen.getByTestId('onboarding-locale-trigger'));
    await screen.findByRole('menu');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(useAppStore.getState().guideOpen).toBe(true);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
