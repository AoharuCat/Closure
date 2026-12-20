// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ONBOARDING_V3_VERSION,
  type CliDiscoveryResult,
  type ModelConfig,
} from '@closure/shared-contracts';
import { OnboardingStage } from '../src/features/onboarding/OnboardingStage';
import { RolesRetrievalGroup } from '../src/features/model-settings/RolesRetrievalGroup';
import {
  __resetAntigravityAutoProvisionForTest,
  tryAutoProvisionAntigravityCli,
} from '../src/features/model-settings/useAntigravityAutoProvision';
import { ProjectsPage } from '../src/pages/projects/ProjectsPage';
import { LeaderPersonaCardGroup } from '../src/shared/components/settings/LeaderPersonaCardGroup';
import { SettingsScrollResetContext } from '../src/shared/components/settings/settingsScroll';
import { ModelAssignmentSections } from '../src/features/model-settings/ModelAssignmentSections';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { SUPPORTED_LOCALES, loadLocale, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';

const uiRoot = resolve(__dirname, '..');
const settingsCssRaw = readFileSync(
  resolve(uiRoot, 'src/shared/styles/layout/settings.css'),
  'utf8',
);
const modelRolesCssRaw = readFileSync(
  resolve(uiRoot, 'src/features/model-settings/model-roles.css'),
  'utf8',
);

function makeAgyReadyDiscovery(): CliDiscoveryResult {
  return {
    protocol: 'antigravity-cli',
    status: 'ready',
    executable: 'C:/Users/dev/AppData/Local/agy/bin/agy.exe',
    version: '1.5.14',
    detail: 'cli-ready',
    checkedAt: 1_700_000_000_000,
    models: [
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', availability: 'catalog' },
      { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', availability: 'catalog' },
    ],
  };
}

beforeEach(() => {
  localStorage.clear();
  __resetAntigravityAutoProvisionForTest();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useModalStackStore.setState({ entries: [] });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    locale: 'zh-CN',
    theme: 'light',
    themePalette: 'sakura',
    currentProject: null,
    recentProjects: [],
    modelConfig: { keys: [] },
    localEmbeddingStatus: null,
    guideOpen: false,
    onboardingModalMode: 'full',
    onboarding: undefined,
    preferencesPresence: 'absent',
    preferencesReadState: 'available',
    settingsDialogOpen: false,
    paletteOpen: false,
    aboutDialogOpen: false,
    newProjectDialogOpen: false,
  } as never);
});

afterEach(() => {
  cleanup();
  __resetAntigravityAutoProvisionForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Wave U1 UI polish regressions', () => {
  it('P1-1: fresh install enters 1/4 Setup Guide even when Antigravity CLI auto-provisions on first boot, and Step 2 shows AGY ready', async () => {
    document.documentElement.dataset.motion = 'reduced';
    const discovery = makeAgyReadyDiscovery();
    (window as unknown as Record<string, unknown>).closureDesktop = {
      getAgyBridgeStatus: vi.fn(async () => ({ enabled: false, consented: false })),
      getLocalEmbeddingStatus: vi.fn(async () => null),
      models: {
        discoverCliProvider: vi.fn(async (input: { protocol?: string } | string) => {
          const protocol = typeof input === 'string' ? input : input?.protocol;
          return protocol === 'antigravity-cli'
            ? discovery
            : {
                protocol: protocol ?? 'unknown',
                status: 'unavailable',
                models: [],
                checkedAt: Date.now(),
              };
        }),
      },
      settings: {
        loadModelConfig: vi.fn(async () => useAppStore.getState().modelConfig),
        saveModelConfig: vi.fn(async () => undefined),
        loadUserPreferences: vi.fn(async () => ({
          theme: 'system',
          locale: 'zh-CN',
          preferencesPresence: 'absent' as const,
        })),
        saveUserPreferences: vi.fn(async () => undefined),
        listImportedFonts: vi.fn(async () => []),
      },
    };

    const provisioned = await tryAutoProvisionAntigravityCli({
      getLatestModelConfig: () => useAppStore.getState().modelConfig,
      setModelConfig: async (next) => {
        useAppStore.setState({ modelConfig: next });
      },
      isReadOnly: () => false,
    });
    expect(provisioned).toBe(true);
    expect(useAppStore.getState().modelConfig.keys).toHaveLength(1);
    expect(useAppStore.getState().modelConfig.keys[0]?.protocol).toBe('antigravity-cli');

    // Must still auto-open 1/4 full onboarding, NOT whats-new!
    expect(useAppStore.getState().resolveAutoOnboardingMode()).toBe('full');

    render(
      <ClosureFluentProvider>
        <OnboardingStage />
      </ClosureFluentProvider>,
    );

    const step1Dialog = await screen.findByRole('dialog', { name: '新手引导 · 1/4' });
    expect(step1Dialog).toHaveAttribute('data-onboarding-mode', 'full');

    // Advance to Step 2 -> sees Antigravity CLI already ready & has zero nested buttons
    fireEvent.click(screen.getByTestId('onboarding-next-btn'));
    const step2Dialog = await screen.findByRole('dialog', { name: '新手引导 · 2/4' });
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-model-readiness').textContent).toContain(
        'Antigravity CLI',
      ),
    );
    expect(step2Dialog.querySelectorAll('button button, [role="button"] button')).toHaveLength(0);

    // P2-2: Step 2 footer uses 「设置 › 用量」 without obsolete monthly budget guardrail wording
    const footerTip = within(step2Dialog).getByText(/设置 › 用量/);
    const footerText = footerTip.parentElement?.textContent ?? footerTip.textContent ?? '';
    expect(footerText).toContain('设置 › 用量');
    expect(footerText).not.toContain('用量与预算');
    expect(footerText).not.toContain('月度预算护栏');
  });

  it('P1-2: ModelAssignmentSections triggers settings scroll reset on sub-tab switch and ResearchSettingsPage uses opaque sticky header tokens', () => {
    const resetScroll = vi.fn();
    render(
      <ClosureFluentProvider>
        <SettingsScrollResetContext.Provider value={resetScroll}>
          <ModelAssignmentSections
            t={(key) => translate('zh-CN', key)}
            modelConfig={{ keys: [] }}
            save={vi.fn(async () => true)}
          />
        </SettingsScrollResetContext.Provider>
      </ClosureFluentProvider>,
    );

    const enhancedTab = screen.getByTestId('model-roles-subtab-enhanced');
    fireEvent.click(enhancedTab);
    expect(resetScroll).toHaveBeenCalledTimes(1);

    // ResearchSettingsPage sticky header must be opaque with semantic surface + border + --z-sticky
    // (1 desktop rule + 1 narrow-viewport responsive override)
    const stickyBlockMatch = settingsCssRaw.match(
      /\.research-settings-page > \.settings-page-header\s*\{[\s\S]*?\}/g,
    );
    expect(stickyBlockMatch).toHaveLength(2);
    expect(stickyBlockMatch![0]).toContain('position: sticky;');
    expect(stickyBlockMatch![0]).toContain('z-index: var(--z-sticky);');
    expect(stickyBlockMatch![0]).toContain('background: var(--settings-surface);');
    expect(stickyBlockMatch![0]).toContain('border-bottom: 1px solid var(--settings-card-stroke);');
  });

  it('P2-1 & P2-2 & P2-3: all 10 locales have zero colored emojis on showcase/story-graph keys, updated copy, and localized skipToMain/emptyShowcaseCta', async () => {
    for (const locale of SUPPORTED_LOCALES) {
      await loadLocale(locale);
      const whatsNewShowcase = translate(locale, 'guide.v3.footer.whatsNewShowcase');
      const step4Showcase = translate(locale, 'guide.v3.step4.showcaseCta');
      const storyGraphCardTitle = translate(locale, 'storyGraph.cardTitle');
      const storyGraphRebuild = translate(locale, 'storyGraph.rebuildAction');
      const skipToMain = translate(locale, 'nav.skipToMain');
      const emptyShowcase = translate(locale, 'projects.emptyShowcaseCta');
      const localReadyHint = translate(locale, 'modelRoles.embeddingLocalReadyHint');
      const agyBridgeTitle = translate(locale, 'agyBridge.sectionTitle');
      const agyDisclosure = translate(locale, 'agyTextAgent.disclosureIndependent');
      const cloudGroupTitle = translate(locale, 'settings.modelCloudGroupTitle');
      const enhancedJump = translate(locale, 'modelRoles.enhancedReadinessJumpApi');

      expect(whatsNewShowcase).not.toContain('✨');
      expect(step4Showcase).not.toContain('✨');
      expect(storyGraphCardTitle).not.toBe('storyGraph.cardTitle');
      expect(storyGraphCardTitle).not.toContain('⚡');
      expect(storyGraphCardTitle).not.toContain('✨');
      expect(storyGraphRebuild).not.toBe('storyGraph.rebuildAction');
      expect(storyGraphRebuild).not.toContain('⚡');
      expect(skipToMain).not.toBe('nav.skipToMain');
      expect(emptyShowcase).not.toBe('projects.emptyShowcaseCta');
      expect(localReadyHint).not.toBe('modelRoles.embeddingLocalReadyHint');
      expect(agyDisclosure).toContain(agyBridgeTitle);
      expect(enhancedJump).toContain(cloudGroupTitle);

      if (locale !== 'en-US') {
        expect(skipToMain).not.toBe('Skip to main content');
        expect(emptyShowcase).not.toBe('Try Live Showcase Novel');
      }
    }

    // Specific zh-CN & ja-JP spot checks
    expect(translate('zh-CN', 'guide.v3.step3.cards.writing_1.desc')).toContain(
      '配合前文防剧透参考栏',
    );
    expect(translate('zh-CN', 'guide.v3.step3.cards.writing_1.desc')).not.toContain(
      '配合 前文防剧透参考栏',
    );
    expect(translate('zh-CN', 'agyTextAgent.disclosureIndependent')).not.toContain('MCP 工具桥');
    expect(translate('zh-CN', 'modelRoles.enhancedReadinessJumpApi')).toContain('云端 API 与账号');
    expect(translate('ja-JP', 'nav.skipToMain')).toBe('メインコンテンツへ移動');
    expect(translate('ja-JP', 'projects.emptyShowcaseCta')).toBe(
      '『魔法少女ライスシャワー』実地デモを体験',
    );
  });

  it('P2-1: Onboarding whats-new showcase CTA renders FluentIcon without sparkle emoji', async () => {
    document.documentElement.dataset.motion = 'reduced';
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      locale: 'zh-CN',
      guideOpen: true,
      onboardingModalMode: 'whats-new',
      onboarding: { contentVersion: ONBOARDING_V3_VERSION, status: 'completed', sections: {} },
    });

    render(
      <ClosureFluentProvider>
        <OnboardingStage />
      </ClosureFluentProvider>,
    );

    await screen.findByRole('dialog', { name: 'Closure 0.5.0 · 全功能速览' });
    const showcaseBtn = screen.getByTestId('onboarding-whats-new-showcase-btn');
    expect(showcaseBtn.textContent).not.toContain('✨');
    expect(showcaseBtn.querySelector('svg')).not.toBeNull();
  });

  it('P2-2: RolesRetrievalGroup shows local EmbeddingGemma ready status instead of cloud bge-m3 prompt when local engine is ready', () => {
    useAppStore.setState({
      localEmbeddingStatus: {
        backend: 'local',
        activeBackend: 'local',
        runtime: { phase: 'ready' },
        artifacts: { phase: 'downloaded' },
        vectorAdmission: true,
      } as never,
    });

    const emptyConfig: ModelConfig = { keys: [] };
    const { rerender } = render(
      <ClosureFluentProvider>
        <RolesRetrievalGroup
          t={(key) => translate('zh-CN', key)}
          modelConfig={emptyConfig}
          save={vi.fn(async () => true)}
        />
      </ClosureFluentProvider>,
    );

    const readyHint = screen.getByTestId('embedding-local-ready-hint');
    expect(readyHint.textContent).toContain('EmbeddingGemma 2');
    expect(screen.queryByText(/bge-m3/)).toBeNull();

    // When local engine is unavailable, falls back to standard cloud hint
    act(() => {
      useAppStore.setState({
        localEmbeddingStatus: {
          backend: 'cloud',
          activeBackend: 'cloud',
          runtime: { phase: 'idle' },
          artifacts: { phase: 'not-downloaded' },
          vectorAdmission: false,
        } as never,
      });
    });
    rerender(
      <ClosureFluentProvider>
        <RolesRetrievalGroup
          t={(key) => translate('zh-CN', key)}
          modelConfig={emptyConfig}
          save={vi.fn(async () => true)}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('embedding-local-ready-hint')).toBeNull();
    expect(screen.getByText(translate('zh-CN', 'settings.embeddingModelHint'))).toBeInTheDocument();
  });

  it('P2-3: ProjectsPage empty state deduplicates ja-JP showcase CTA and welcome section shows it when history exists', async () => {
    await loadLocale('ja-JP');
    useAppStore.setState({
      resolvedLocale: 'ja-JP',
      locale: 'ja-JP',
      currentProject: null,
      recentProjects: [],
    } as never);
    (window as unknown as Record<string, unknown>).closureDesktop = {
      project: { listRegisteredProjects: vi.fn(async () => []) },
      fs: { pathExists: vi.fn(async () => false) },
    };

    const { rerender } = render(
      <ClosureFluentProvider>
        <ProjectsPage />
      </ClosureFluentProvider>,
    );

    const emptyShowcaseButtons = await screen.findAllByRole('button', {
      name: '『魔法少女ライスシャワー』実地デモを体験',
    });
    expect(emptyShowcaseButtons).toHaveLength(1);
    expect(screen.queryByTestId('welcome-open-showcase-btn')).toBeNull();
    expect(screen.queryByText('Try Live Showcase Novel')).toBeNull();

    // When recent projects exist, welcome section shows the secondary showcase entry without English fallback
    const sampleProject = {
      projectId: 'ja-demo-1',
      name: '星屑の回廊',
      path: '/tmp/ja-demo-1',
      type: 'novel' as const,
    };
    (window as unknown as Record<string, unknown>).closureDesktop = {
      project: { listRegisteredProjects: vi.fn(async () => [sampleProject]) },
      fs: { pathExists: vi.fn(async () => true) },
    };
    act(() => {
      useAppStore.setState({
        recentProjects: [sampleProject],
      } as never);
    });
    rerender(
      <ClosureFluentProvider>
        <ProjectsPage />
      </ClosureFluentProvider>,
    );

    const welcomeShowcaseBtn = await screen.findByTestId('welcome-open-showcase-btn');
    expect(welcomeShowcaseBtn).toHaveTextContent('『魔法少女ライスシャワー』実地デモを体験');
    expect(
      screen.getAllByRole('button', { name: '『魔法少女ライスシャワー』実地デモを体験' }),
    ).toHaveLength(1);
    expect(screen.queryByText('Try Live Showcase Novel')).toBeNull();
  });

  it('P2-4: LeaderPersonaCardGroup harmonizes default and neko preset badges and model-roles.css keeps dual execution mode cards equal height', () => {
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      leaderPersonaHydrated: true,
    } as never);
    (window as unknown as Record<string, unknown>).closureDesktop = {
      loadLeaderPersonaSettings: vi.fn(async () => ({})),
    };

    const { container } = render(
      <ClosureFluentProvider>
        <LeaderPersonaCardGroup t={(key) => translate('zh-CN', key)} />
      </ClosureFluentProvider>,
    );

    const defaultBadge = container.querySelector('.leader-persona-preset-badge--default');
    const nekoBadge = container.querySelector('.leader-persona-preset-badge--neko');
    expect(defaultBadge).not.toBeNull();
    expect(nekoBadge).not.toBeNull();
    expect(nekoBadge?.textContent).toContain('内置猫娘');
    expect(defaultBadge?.textContent).toContain('默认推荐');

    // Equal-height alignment CSS guards for enhanced execution mode radio cards
    expect(modelRolesCssRaw).toContain('align-items: stretch;');
    expect(modelRolesCssRaw).toContain('flex-direction: column;');
    expect(modelRolesCssRaw).toMatch(/\.enhanced-execution-mode-card\s*\{[\s\S]*?height:\s*100%/);
  });
});
