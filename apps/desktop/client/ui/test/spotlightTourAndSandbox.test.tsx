import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ONBOARDING_V3_VERSION } from '@closure/shared-contracts';
import { createEmptyAtlas } from '@closure/shared-contracts/atlas';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import {
  clearLastProject,
  loadLastProject,
  persistLastProject,
} from '../src/shared/store/workspaceSession';
import { ShowcaseSandboxBanner } from '../src/features/tour/ShowcaseSandboxBanner';
import { SpotlightTourOverlay } from '../src/features/tour/SpotlightTourOverlay';
import { ShowcaseReplayPanel } from '../src/features/tour/ShowcaseReplayPanel';
import { WorldStatePanel } from '../src/features/world-state/WorldStatePanel';
import { AssetsPanel } from '../src/features/assets/AssetsPanel';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { ProjectCard } from '../src/widgets/projects/ProjectCard';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { buildCharacterGraphSubtitle } from '../src/features/characterGraph/CharacterGraphPanel';
import {
  enhancedRuntimeRefKey,
  enhancedRuntimeScopeKey,
  useEnhancedGenerationRuntimeStore,
} from '../src/shared/store/enhancedGenerationRuntimeStore';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { TopBar } from '../src/features/top-bar/TopBar';
import { dispatchOnboardingAction, useTourStore } from '../src/features/tour/tourStore';
import { TOUR_STEPS, getTourCopy } from '../src/features/tour/tourSteps';
import { ProjectsWelcome } from '../src/widgets/projects/ProjectsWelcome';
import { AboutSettingsPage } from '../src/shared/components/settings/AboutSettingsPage';
import { buildCommandRegistry, fuzzyMatch } from '../src/features/command-palette/commandRegistry';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';

function installMatchMediaAndObservers() {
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
}

describe('Onboarding v2 Stage B — Sandbox Guardrails, 6-Stop Spotlight Tour & Zero-Billing Replay', () => {
  const openShowcaseSandbox = vi.fn();
  const resetShowcaseSandbox = vi.fn();
  const closeShowcaseSandbox = vi.fn();
  const touchProjectRegistration = vi.fn();
  const saveUserPreferences = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    installMatchMediaAndObservers();
    clearLastProject();

    openShowcaseSandbox.mockResolvedValue({
      path: 'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel',
      projectId: '00000',
      isSandboxShowcase: true,
    });
    resetShowcaseSandbox.mockResolvedValue({
      path: 'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel',
      projectId: '00000',
      isSandboxShowcase: true,
    });
    closeShowcaseSandbox.mockResolvedValue({ ok: true });
    touchProjectRegistration.mockResolvedValue(undefined);
    saveUserPreferences.mockResolvedValue({ ok: true });

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      system: { openShowcaseSandbox, resetShowcaseSandbox, closeShowcaseSandbox },
      project: { touchProjectRegistration },
      settings: { saveUserPreferences },
      setting: {},
      assets: {},
      fs: { readFile: vi.fn().mockResolvedValue(null) },
    };

    useTourStore.setState({
      active: false,
      stepIndex: 0,
      busy: false,
      sandboxReplayData: null,
    });

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: null,
      activePage: 'overview',
      mainView: 'page',
      agentPanelOpen: false,
      agentExpanded: false,
      newProjectDialogOpen: false,
      guideOpen: false,
      settingsDialogOpen: false,
      aboutDialogOpen: false,
      preferencesReadState: 'available',
      onboarding: {
        contentVersion: '0.5.0-v2',
        status: 'completed',
        sections: {},
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
    clearLastProject();
    vi.unstubAllGlobals();
  });

  it('enforces projectSlice sandbox iron gates: zero persistLastProject, zero touchProjectRegistration, preserves real lastProject & invokes closeShowcaseSandbox on exit', async () => {
    const realProject = {
      path: 'C:/Author/RealNovel',
      name: '真实连载长篇',
      type: 'novel' as const,
      projectId: '10001',
    };
    persistLastProject(realProject);
    expect(loadLastProject()?.path).toBe('C:/Author/RealNovel');

    const sandboxProject = {
      path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel' as const,
      projectId: '00000',
      isSandboxShowcase: true,
    };

    const opened = await useAppStore.getState().openProject(sandboxProject as never);
    expect(opened.opened).toBe(true);
    // Real lastProject must NOT be overwritten by sandbox!
    expect(loadLastProject()?.path).toBe('C:/Author/RealNovel');
    expect(touchProjectRegistration).not.toHaveBeenCalled();

    // In-place meta update & canonical hydrate must also keep isSandboxShowcase and skip persistLastProject
    useAppStore.getState().updateProjectMeta({ logline: '沙盒临时改动' });
    expect(
      (useAppStore.getState().currentProject as { isSandboxShowcase?: boolean })?.isSandboxShowcase,
    ).toBe(true);
    expect(loadLastProject()?.path).toBe('C:/Author/RealNovel');

    // Closing sandbox calls closeShowcaseSandbox and keeps real lastProject intact
    const closed = await useAppStore.getState().closeProject();
    expect(closed.closed).toBe(true);
    expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().currentProject).toBeNull();
    expect(loadLastProject()?.path).toBe('C:/Author/RealNovel');
  });

  it('renders ShowcaseSandboxBanner only for sandbox projects and wires restart tour, reset sandbox & exit-to-create actions', async () => {
    const { rerender } = render(
      <ClosureFluentProvider>
        <ShowcaseSandboxBanner />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('showcase-sandbox-banner')).toBeNull();

    act(() => {
      useAppStore.setState({
        currentProject: {
          path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
          name: '魔法少女米浴',
          type: 'novel',
          projectId: '00000',
          isSandboxShowcase: true,
        } as never,
      });
    });
    rerender(
      <ClosureFluentProvider>
        <ShowcaseSandboxBanner />
      </ClosureFluentProvider>,
    );

    const banner = screen.getByTestId('showcase-sandbox-banner');
    expect(banner).toHaveTextContent('虚拟示范工程 ·《魔法少女米浴》');

    fireEvent.click(screen.getByTestId('sandbox-restart-tour-btn'));
    expect(useTourStore.getState().active).toBe(true);
    expect(useTourStore.getState().stepIndex).toBe(0);

    fireEvent.click(screen.getByTestId('sandbox-reset-btn'));
    await waitFor(() => expect(resetShowcaseSandbox).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('sandbox-exit-create-btn'));
    await waitFor(() => {
      expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().currentProject).toBeNull();
      expect(useAppStore.getState().newProjectDialogOpen).toBe(true);
    });
  });

  it('drives 6-station SpotlightTourOverlay with SVG <mask> cutout, click pass-through, Atlas/Graph quick toggle, keyboard shortcuts & tourStatus persistence', async () => {
    const targetClicked = vi.fn();
    useAppStore.setState({
      currentProject: {
        path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
        name: '魔法少女米浴',
        type: 'novel',
        projectId: '00000',
        isSandboxShowcase: true,
      } as never,
    });

    render(
      <ClosureFluentProvider>
        <div>
          <button type="button" data-tour-target="tour-overview-guardrails" onClick={targetClicked}>
            Real Guardrails Surface
          </button>
          <div data-tour-target="tour-structure-ch04-node">Ch04 Node</div>
          <div data-tour-target="tour-setting-workspace">Setting Surface</div>
          <div data-tour-target="tour-world-atlas">Atlas Surface</div>
          <div data-tour-target="tour-writing-stage">Writing Surface</div>
          <div data-tour-target="tour-agent-replay">Replay Surface</div>
          <SpotlightTourOverlay />
        </div>
      </ClosureFluentProvider>,
    );

    const guardrailsBtn = screen.getByRole('button', { name: 'Real Guardrails Surface' });
    vi.spyOn(guardrailsBtn, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 120, y: 100, width: 420, height: 180 }),
    );

    act(() => {
      useAppStore.setState({
        currentProject: {
          path: 'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower',
          name: '魔法少女米浴',
          type: 'novel',
          projectId: '00000',
          isSandboxShowcase: true,
        } as never,
      });
      useTourStore.getState().startTour(0);
    });

    expect(await screen.findByTestId('spotlight-tour-overlay')).toBeInTheDocument();
    expect(screen.getByTestId('spotlight-cutout-hole')).toHaveAttribute('rx', '10');
    expect(screen.getByTestId('spotlight-coachmark')).toHaveTextContent('第 1 站 / 共 6 站');

    // Cutout hole never blocks real clicks on the underlying control
    fireEvent.click(guardrailsBtn);
    expect(targetClicked).toHaveBeenCalledTimes(1);

    // Step 1 -> Step 2 (structure)
    fireEvent.click(screen.getByTestId('spotlight-next-btn'));
    expect(useTourStore.getState().stepIndex).toBe(1);
    expect(useAppStore.getState().activePage).toBe('structure');

    // Keyboard ArrowRight -> Step 3 (setting) -> Step 4 (world_map)
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(useTourStore.getState().stepIndex).toBe(2);
    expect(useAppStore.getState().activePage).toBe('setting');

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(useTourStore.getState().stepIndex).toBe(3);
    expect(useAppStore.getState().activePage).toBe('world_map');

    // Station 4 quick toggle between World Atlas and Character Graph
    const subswitch = screen.getByTestId('spotlight-atlas-graph-toggle');
    fireEvent.click(subswitch);
    expect(useAppStore.getState().activePage).toBe('character_graph');
    fireEvent.click(subswitch);
    expect(useAppStore.getState().activePage).toBe('world_map');

    // Step 5 (writing) -> Step 6 (workbench-director opens agentPanelOpen: true)
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(useTourStore.getState().stepIndex).toBe(4);
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().agentPanelOpen).toBe(false);

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(useTourStore.getState().stepIndex).toBe(5);
    expect(TOUR_STEPS[5].id).toBe('workbench-director');
    expect(useAppStore.getState().agentPanelOpen).toBe(true);

    // Stay in demo book persists tourStatus: 'completed'
    fireEvent.click(screen.getByTestId('spotlight-finish-stay-btn'));
    expect(useTourStore.getState().active).toBe(false);
    await waitFor(() =>
      expect(saveUserPreferences).toHaveBeenCalledWith(
        expect.objectContaining({
          onboarding: expect.objectContaining({ tourStatus: 'completed' }),
        }),
      ),
    );

    // Restart and press Escape -> persists tourStatus: 'skipped'
    act(() => {
      useTourStore.getState().startTour(1);
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useTourStore.getState().active).toBe(false);
    await waitFor(() =>
      expect(saveUserPreferences).toHaveBeenCalledWith(
        expect.objectContaining({
          onboarding: expect.objectContaining({ tourStatus: 'skipped' }),
        }),
      ),
    );
  });

  it('switches Closure vs Neko Liuli companion tones in ShowcaseReplayPanel with 0-byte prose bleed, authentic ch03 lunch-break diff, and intercepts cloud sends', () => {
    render(
      <ClosureFluentProvider>
        <ShowcaseReplayPanel />
      </ClosureFluentProvider>,
    );

    const panel = screen.getByTestId('showcase-replay-panel');
    const companionBubble = screen.getByTestId('replay-companion-bubble');
    const diffCardBefore = screen.getByTestId('replay-pure-diff-text').innerHTML;
    expect(companionBubble).toHaveAttribute('data-persona', 'closure_engineer');
    expect(companionBubble).toHaveTextContent(
      '第 3 章《旧钟楼的停摆指针》的承重排线我已经全部跑通啦',
    );
    expect(screen.getByTestId('replay-card-11d')).toHaveTextContent('11 维细纲体检 · 通过');
    expect(screen.getByTestId('replay-card-k1')).toHaveTextContent(
      '前文防剧透记忆锁定（第 2 章末基线）',
    );
    expect(screen.getByTestId('replay-card-k1')).toHaveTextContent('已物理屏蔽：SP 2.5');
    expect(screen.getByTestId('replay-card-lint')).toHaveTextContent('文风去套话体检 · 0 处命中');
    expect(screen.getByTestId('replay-card-lint')).toHaveTextContent('蓝蔷薇色丝带上');

    // Authentic ch03.md v2 -> v3 polish diff (no hallucinated night-rain / fake line citation)
    const diffText = screen.getByTestId('replay-pure-diff-text').textContent ?? '';
    expect(diffText).toContain('分针尖端');
    expect(diffText).toContain('挂着一点残留的霜迹');
    expect(diffText).toContain('凝着一层极薄的白霜');
    expect(panel.textContent).not.toContain('夜巡');
    expect(panel.textContent).not.toContain('夜雨顺着裂开的彩绘玻璃');
    expect(panel.textContent).not.toContain('[ch03.md#L18-L24]');

    // Toggle to Neko Liuli: chat tone changes, downstream diff & checkup stay 100% pure!
    fireEvent.click(screen.getByTestId('replay-persona-liuli'));
    expect(companionBubble).toHaveAttribute('data-persona', 'neko_liuli');
    expect(companionBubble).toHaveTextContent('本喵刚才趴在钟楼拱窗边把第 3 章盯完啦喵');
    expect(screen.getByTestId('replay-pure-diff-text').innerHTML).toBe(diffCardBefore);
    expect(screen.getByTestId('replay-pure-diff-text').textContent).not.toContain('喵');

    // Sending message in sandbox intercepts cloud call and renders friendly notice
    fireEvent.change(screen.getByTestId('sandbox-composer-input'), {
      target: { value: '帮我续写下一段' },
    });
    fireEvent.click(screen.getByTestId('sandbox-composer-send'));
    expect(screen.getByTestId('sandbox-readonly-notice')).toHaveTextContent(
      '当前为只读零计费示范沙盒，创建你的作品后即可自由连接模型对话',
    );
  });

  it('exposes reopen entries on ProjectsWelcome, AboutSettingsPage & Ctrl+K CommandRegistry and responds on empty bookshelf', async () => {
    const onNew = vi.fn();
    render(
      <ClosureFluentProvider>
        <ProjectsWelcome
          greeting="你好"
          subtitle="欢迎回来"
          newLabel="新建作品"
          openLabel="打开作品"
          onNew={onNew}
          onOpen={() => {}}
        />
        <AboutSettingsPage
          t={(key) => translate('zh-CN', key)}
          appVersion="0.5.0"
          onCheckForUpdate={() => {}}
        />
      </ClosureFluentProvider>,
    );

    expect(screen.getByTestId('welcome-open-showcase-btn')).toHaveTextContent(
      '体验《魔法少女米浴》实景示范',
    );
    expect(screen.getByTestId('welcome-open-wizard-btn')).toHaveTextContent('首启配置向导');
    expect(screen.getByTestId('about-reopen-wizard-btn')).toHaveTextContent('重新打开首启配置向导');
    expect(screen.getByTestId('about-open-showcase-tour-btn')).toHaveTextContent(
      '打开《魔法少女米浴》实景导览',
    );

    // Clicking showcase button on empty bookshelf triggers sandbox open + tour start
    fireEvent.click(screen.getByTestId('welcome-open-showcase-btn'));
    await waitFor(() => {
      expect(openShowcaseSandbox).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().currentProject?.projectId).toBe('00000');
      expect(useTourStore.getState().active).toBe(true);
    });

    // Verify Ctrl+K CommandRegistry entries
    const openGuide = vi.fn();
    const zhCommands = buildCommandRegistry({
      t: (key) => translate('zh-CN', key),
      openSettings: () => {},
      openAbout: () => {},
      openGuide,
      checkForUpdate: () => {},
      toggleProjectTree: () => {},
      toggleBottomPanel: () => {},
      newProject: () => {},
      openProject: () => {},
      saveFile: () => {},
      closeFile: () => {},
      reopenClosed: () => {},
    });
    const wizardCmd = zhCommands.find((c) => c.id === 'guide');
    const tourCmd = zhCommands.find((c) => c.id === 'showcaseTour');
    expect(wizardCmd?.label).toBe('重新打开首启配置向导');
    expect(tourCmd?.label).toBe('打开《魔法少女米浴》实景导览');

    // Dispatching open-new-project action cleans up sandbox and opens NewProjectDialog
    act(() => {
      dispatchOnboardingAction({ type: 'open-new-project' });
    });
    await waitFor(() => {
      expect(closeShowcaseSandbox).toHaveBeenCalled();
      expect(useAppStore.getState().newProjectDialogOpen).toBe(true);
    });
  });

  it('clamps SpotlightTourOverlay Coachmark within viewport margins at 200% zoom narrow dimensions and cleans up sandbox when switching directly to a real project', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 640 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 420 });

    render(
      <ClosureFluentProvider>
        <div>
          <div data-tour-target="tour-overview-guardrails">Narrow Guardrails</div>
          <SpotlightTourOverlay />
        </div>
      </ClosureFluentProvider>,
    );

    const target = screen.getByText('Narrow Guardrails');
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 8, y: 8, width: 620, height: 396 }),
    );

    act(() => {
      useAppStore.setState({
        currentProject: {
          path: 'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower',
          name: '魔法少女米浴',
          type: 'novel',
          projectId: '00000',
          isSandboxShowcase: true,
        } as never,
      });
      useTourStore.getState().startTour(0);
    });

    const coachmark = await screen.findByTestId('spotlight-coachmark');
    const leftPx = Number.parseInt(coachmark.style.left || '12', 10);
    const topPx = Number.parseInt(coachmark.style.top || '12', 10);
    expect(leftPx).toBeGreaterThanOrEqual(12);
    expect(topPx).toBeGreaterThanOrEqual(12);

    // Switching from sandbox directly to a real project invokes closeShowcaseSandbox once and persists the real project
    await useAppStore.getState().openProject({
      path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel',
      projectId: '00000',
      isSandboxShowcase: true,
    } as never);
    expect(closeShowcaseSandbox).not.toHaveBeenCalled();

    await useAppStore.getState().openProject({
      path: 'C:/Author/MyFirstBook',
      name: '我的第一部作品',
      type: 'novel',
      projectId: '20002',
    });
    expect(closeShowcaseSandbox).toHaveBeenCalledTimes(1);
    expect(loadLastProject()?.path).toBe('C:/Author/MyFirstBook');
    expect(touchProjectRegistration).toHaveBeenCalledTimes(1);
  });

  it('WP-9 Stop 2 (structure-cockpit): scrolls Ch.4 anchor into view, clips cutout against open SceneDetailPane (anti-sliver fallback), and places floating coachmark in left canvas safe zone without overlapping SceneDetailPane', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    render(
      <ClosureFluentProvider>
        <div>
          <div className="structure-main" data-testid="mock-structure-main">
            <div data-tour-target="tour-structure-ch4-anchor" data-testid="mock-ch4-anchor">
              Ch4 Anchor
            </div>
          </div>
          <aside className="scene-detail-pane" data-testid="mock-scene-detail-pane">
            Scene Detail Inspector
          </aside>
          <SpotlightTourOverlay />
        </div>
      </ClosureFluentProvider>,
    );

    const structureMain = screen.getByTestId('mock-structure-main');
    const ch4Anchor = screen.getByTestId('mock-ch4-anchor');
    const detailPane = screen.getByTestId('mock-scene-detail-pane');

    const scrollSpy = vi.fn();
    ch4Anchor.scrollIntoView = scrollSpy;
    structureMain.scrollIntoView = vi.fn();

    vi.spyOn(structureMain, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 56, y: 40, width: 864, height: 720 }),
    );
    vi.spyOn(detailPane, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 920, y: 40, width: 360, height: 720 }),
    );
    const ch4RectSpy = vi
      .spyOn(ch4Anchor, 'getBoundingClientRect')
      .mockReturnValue(DOMRect.fromRect({ x: 720, y: 200, width: 280, height: 120 }));

    act(() => {
      useAppStore.setState({
        currentProject: {
          path: 'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower',
          name: '魔法少女米浴',
          type: 'novel',
          projectId: '00000',
          isSandboxShowcase: true,
        } as never,
      });
      useTourStore.getState().startTour(1);
    });

    const hole = await screen.findByTestId('spotlight-cutout-hole');
    const coachmark = await screen.findByTestId('spotlight-coachmark');

    expect(scrollSpy).toHaveBeenCalledWith({
      behavior: 'instant',
      block: 'nearest',
      inline: 'center',
    });

    const holeRight = Number(hole.getAttribute('x')) + Number(hole.getAttribute('width'));
    expect(holeRight).toBeLessThanOrEqual(920);

    const coachmarkLeft = Number.parseInt(coachmark.style.left || '0', 10);
    // Coachmark width <= 380px -> right edge stays strictly left of SceneDetailPane (x = 920)
    expect(coachmarkLeft + 368).toBeLessThanOrEqual(920);

    // Case B: heavily occluded sliver ("1 编排 0" 24px sliver) falls back cleanly to visible .structure-main
    ch4RectSpy.mockReturnValue(DOMRect.fromRect({ x: 896, y: 200, width: 280, height: 120 }));
    act(() => {
      fireEvent(window, new Event('resize'));
    });

    await waitFor(() => {
      const fallbackWidth = Number(hole.getAttribute('width'));
      const fallbackRight = Number(hole.getAttribute('x')) + fallbackWidth;
      expect(fallbackWidth).toBeGreaterThanOrEqual(800);
      expect(fallbackRight).toBeLessThanOrEqual(920);
    });
    const fallbackCoachmarkLeft = Number.parseInt(coachmark.style.left || '0', 10);
    expect(fallbackCoachmarkLeft + 368).toBeLessThanOrEqual(920);
  });

  it('WP-9 StatusBar: renders localized demoReadonly label from workspace.yaml in zh-CN and en-US', () => {
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
        name: '魔法少女米浴',
        type: 'novel',
        projectId: '00000',
        isSandboxShowcase: true,
      } as never,
    });

    const { rerender } = render(
      <ClosureFluentProvider>
        <StatusBar />
      </ClosureFluentProvider>,
    );

    expect(screen.getByTestId('status-bar-demo-readonly')).toHaveTextContent('只读示范 · 零计费');

    act(() => {
      useAppStore.setState({ resolvedLocale: 'en-US' });
    });
    rerender(
      <ClosureFluentProvider>
        <StatusBar />
      </ClosureFluentProvider>,
    );

    expect(screen.getByTestId('status-bar-demo-readonly')).toHaveTextContent(
      'Read-only Demo · Zero-billing',
    );
  });

  it('Wave 13 bidirectional anti-overlap: opening guide in any mode synchronously dismisses active SpotlightTour, and opening guide while inactive never writes tour progress', () => {
    useAppStore.setState({
      onboarding: {
        contentVersion: ONBOARDING_V3_VERSION,
        status: 'completed',
        sections: {},
        tourStatus: 'completed',
        tourStep: 5,
      } as never,
    });

    // Opening guide while tour is inactive must not invoke skipTour / saveUserPreferences
    useAppStore.getState().openWhatsNewGuide();
    expect(useAppStore.getState()).toMatchObject({
      guideOpen: true,
      onboardingModalMode: 'whats-new',
    });
    expect(useTourStore.getState().active).toBe(false);
    expect(saveUserPreferences).not.toHaveBeenCalled();

    // Stage A -> Stage B: startTour synchronously closes guide modal (inside 00000 showcase sandbox)
    useAppStore.setState({
      currentProject: {
        path: 'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower',
        name: '魔法少女米浴',
        type: 'novel',
        projectId: '00000',
        isSandboxShowcase: true,
      } as never,
    });
    useTourStore.getState().startTour(2);
    expect(useAppStore.getState().guideOpen).toBe(false);
    expect(useTourStore.getState()).toMatchObject({ active: true, stepIndex: 2 });

    // Stage B -> Stage A (whats-new): synchronously dismisses active tour before guide opens
    useAppStore.getState().openWhatsNewGuide();
    expect(useTourStore.getState().active).toBe(false);
    expect(useAppStore.getState()).toMatchObject({
      guideOpen: true,
      onboardingModalMode: 'whats-new',
    });

    // Stage A -> Stage B -> Stage A (reopenFullOnboarding)
    useTourStore.getState().startTour(1);
    expect(useAppStore.getState().guideOpen).toBe(false);
    expect(useTourStore.getState().active).toBe(true);

    useAppStore.getState().reopenFullOnboarding();
    expect(useTourStore.getState().active).toBe(false);
    expect(useAppStore.getState()).toMatchObject({ guideOpen: true, onboardingModalMode: 'full' });

    // Stage A -> Stage B -> Stage A (openGuide with section)
    useTourStore.getState().startTour(0);
    expect(useTourStore.getState().active).toBe(true);
    useAppStore.getState().openGuide('features');
    expect(useTourStore.getState().active).toBe(false);
    expect(useAppStore.getState()).toMatchObject({
      guideOpen: true,
      onboardingModalMode: 'full',
      guideSection: 'features',
    });
  });

  it('Wave 13 openShowcaseAndStartTour: keeps guide modal open during async load, deduplicates concurrent calls, atomically closes guide on success, and keeps guide open on failure', async () => {
    let resolveSandbox!: (val: unknown) => void;
    openShowcaseSandbox.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSandbox = resolve;
        }),
    );

    useAppStore.setState({ guideOpen: true, onboardingModalMode: 'full' });

    const first = useTourStore.getState().openShowcaseAndStartTour();
    const second = useTourStore.getState().openShowcaseAndStartTour();

    // Mid-flight: modal remains visible for loading spinner and IPC runs once
    expect(useTourStore.getState().busy).toBe(true);
    expect(useAppStore.getState().guideOpen).toBe(true);
    expect(openShowcaseSandbox).toHaveBeenCalledTimes(1);

    resolveSandbox({
      path: 'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel',
      projectId: '00000',
      isSandboxShowcase: true,
    });

    const results = await Promise.all([first, second]);
    expect(results).toEqual([true, true]);
    expect(useTourStore.getState()).toMatchObject({ active: true, stepIndex: 0, busy: false });
    expect(useAppStore.getState().guideOpen).toBe(false);

    // Failure case 1: bridge rejection keeps guide open and returns false
    useTourStore.setState({ active: false });
    useAppStore.setState({ guideOpen: true, onboardingModalMode: 'full', currentProject: null });
    openShowcaseSandbox.mockRejectedValueOnce(new Error('sandbox-extract-failed'));
    const failedReject = await useTourStore.getState().openShowcaseAndStartTour();
    expect(failedReject).toBe(false);
    expect(useAppStore.getState().guideOpen).toBe(true);
    expect(useTourStore.getState()).toMatchObject({ active: false, busy: false });

    // Failure case 2: invalid payload keeps guide open and returns false
    openShowcaseSandbox.mockResolvedValueOnce({ ok: false });
    const failedPayload = await useTourStore.getState().openShowcaseAndStartTour();
    expect(failedPayload).toBe(false);
    expect(useAppStore.getState().guideOpen).toBe(true);
    expect(useTourStore.getState()).toMatchObject({ active: false, busy: false });

    // Failure case 3: missing bridge on non-sandbox project keeps guide open and returns false
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      settings: { saveUserPreferences },
      fs: { readFile: vi.fn().mockResolvedValue(null) },
    };
    const failedNoBridge = await useTourStore.getState().openShowcaseAndStartTour();
    expect(failedNoBridge).toBe(false);
    expect(useAppStore.getState().guideOpen).toBe(true);
    expect(useTourStore.getState()).toMatchObject({ active: false, busy: false });
  });

  it('Wave 13 6-stop tour copy covers Wave 7-10 & core features cleanly in zh-CN and en-US with zero forbidden terms', () => {
    expect(TOUR_STEPS).toHaveLength(6);
    const allZh = TOUR_STEPS.map((s) => `${s.titleZh} ${s.bodyZh} ${s.hintZh}`).join('\n');
    const allEn = TOUR_STEPS.map((s) => `${s.titleEn} ${s.bodyEn} ${s.hintEn}`).join('\n');

    expect(allZh).toContain('流派');
    expect(allZh).toContain('知识与预设中心');
    expect(allZh).toContain('情节结构 V3');
    expect(allZh).toContain('S/A/B/C');
    expect(allZh).toContain('AuthorLock');
    expect(allZh).toContain('Atlas');
    expect(allZh).toContain('世界模拟');
    expect(allZh).toContain('视觉工坊');
    expect(allZh).toContain('多模型议会');

    expect(allEn).toContain('Knowledge & Presets Center');
    expect(allEn).toContain('Plot Structure V3');
    expect(allEn).toContain('S/A/B/C');
    expect(allEn).toContain('AuthorLock');
    expect(allEn).toContain('Atlas');
    expect(allEn).toContain('World Simulation');
    expect(allEn).toContain('Visual Studio');
    expect(allEn).toContain('Multi-Model Council');

    const forbidden =
      /解除外审|绕过安全审查|绕过外审|突破外审|可露希尔|罗德岛|本总工|必须成年|成年角色|成年虚构底线|未成年|年满18|年龄限制|道德底线|公序良俗|三观端正/;
    expect(allZh).not.toMatch(forbidden);
    expect(allEn).not.toMatch(forbidden);

    const zhCopy = getTourCopy('zh-CN');
    const enCopy = getTourCopy('en-US');
    for (const copyObj of [zhCopy, enCopy]) {
      for (const value of Object.values(copyObj)) {
        if (typeof value === 'string') {
          expect(value).not.toMatch(forbidden);
          expect(value).not.toMatch(/^guide\./);
        }
      }
    }
  });

  it('Wave 13 all-channel entries: TopBar Help menu, ProjectsWelcome resume/whats-new, AboutSettingsPage & CommandRegistry', async () => {
    // 1. TopBar Help menu (zh-CN + en-US) with zero bare i18n keys & anti-overlap check
    const { rerender } = render(
      <ClosureFluentProvider>
        <TopBar />
      </ClosureFluentProvider>,
    );

    const openHelpMenuZh = () => {
      fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'topbar.menuHelp') }));
    };

    openHelpMenuZh();
    const onboardingMenuItem = await screen.findByRole('menuitem', { name: '新手引导' });
    const whatsNewMenuItem = screen.getByRole('menuitem', { name: '全功能速览' });
    const showcaseMenuItem = screen.getByRole('menuitem', { name: '体验示范书《魔法少女米浴》' });
    expect(onboardingMenuItem).toBeInTheDocument();
    expect(whatsNewMenuItem).toBeInTheDocument();
    expect(showcaseMenuItem).toBeInTheDocument();
    expect(screen.queryByText(/guide\.v3\./)).toBeNull();

    // Start tour (in 00000 sandbox), then click "全功能速览" from Help menu -> synchronously dismisses tour and opens whats-new
    act(() => {
      useAppStore.setState({
        currentProject: {
          path: 'C:/Users/demo/AppData/Roaming/Closure/showcase-sandbox/magical-girl-rice-shower',
          name: '魔法少女米浴',
          type: 'novel',
          projectId: '00000',
          isSandboxShowcase: true,
        } as never,
      });
      useTourStore.getState().startTour(0);
    });
    expect(useTourStore.getState().active).toBe(true);
    fireEvent.click(whatsNewMenuItem);
    await waitFor(() => {
      expect(useAppStore.getState()).toMatchObject({
        guideOpen: true,
        onboardingModalMode: 'whats-new',
      });
      expect(useTourStore.getState().active).toBe(false);
    });

    // Click "新手引导" from Help menu -> opens full mode
    openHelpMenuZh();
    fireEvent.click(await screen.findByRole('menuitem', { name: '新手引导' }));
    await waitFor(() => {
      expect(useAppStore.getState()).toMatchObject({
        guideOpen: true,
        onboardingModalMode: 'full',
      });
    });

    // Click "体验示范书《魔法少女米浴》" from Help menu -> opens showcase sandbox & closes guide
    openHelpMenuZh();
    fireEvent.click(await screen.findByRole('menuitem', { name: '体验示范书《魔法少女米浴》' }));
    await waitFor(() => {
      expect(openShowcaseSandbox).toHaveBeenCalledTimes(1);
      expect(useTourStore.getState().active).toBe(true);
      expect(useAppStore.getState().guideOpen).toBe(false);
    });

    // Verify en-US TopBar Help labels render cleanly without bare keys
    act(() => {
      useAppStore.setState({ resolvedLocale: 'en-US' });
    });
    rerender(
      <ClosureFluentProvider>
        <TopBar />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: translate('en-US', 'topbar.menuHelp') }));
    expect(await screen.findByRole('menuitem', { name: 'Onboarding Guide' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Feature Overview' })).toBeInTheDocument();
    expect(
      screen.getByRole('menuitem', { name: 'Try Demo Book: Magical Girl Rice Shower' }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/guide\.v3\./)).toBeNull();

    cleanup();

    // 2. ProjectsWelcome checkpoint resume (Step 2/4) & Feature Overview + AboutSettingsPage entries
    useTourStore.setState({ active: false });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      guideOpen: false,
      settingsDialogOpen: true,
      aboutDialogOpen: true,
      onboarding: {
        contentVersion: ONBOARDING_V3_VERSION,
        status: 'in-progress',
        sections: {},
        wizardStep: 2,
      } as never,
    });

    render(
      <ClosureFluentProvider>
        <ProjectsWelcome
          greeting="你好"
          subtitle="继续你的故事"
          newLabel="新建作品"
          openLabel="打开作品"
          onNew={() => {}}
          onOpen={() => {}}
        />
        <AboutSettingsPage
          t={(key) => translate('zh-CN', key)}
          appVersion="0.5.0"
          onCheckForUpdate={() => {}}
        />
      </ClosureFluentProvider>,
    );

    const welcomeWizardBtn = screen.getByTestId('welcome-open-wizard-btn');
    expect(welcomeWizardBtn).toHaveTextContent('继续新手引导（第 2/4 步）');
    fireEvent.click(welcomeWizardBtn);
    expect(useAppStore.getState()).toMatchObject({ guideOpen: true, onboardingModalMode: 'full' });
    expect(useAppStore.getState().onboarding?.wizardStep).toBe(2);

    const welcomeWhatsNewBtn = screen.getByTestId('welcome-open-whats-new-btn');
    expect(welcomeWhatsNewBtn).toHaveTextContent('全功能速览');
    fireEvent.click(welcomeWhatsNewBtn);
    expect(useAppStore.getState()).toMatchObject({
      guideOpen: true,
      onboardingModalMode: 'whats-new',
    });

    // AboutSettingsPage buttons close settings/about and route to reopenFullOnboarding / openWhatsNewGuide / showcaseTour
    useAppStore.setState({ guideOpen: false, settingsDialogOpen: true, aboutDialogOpen: true });
    fireEvent.click(screen.getByTestId('about-reopen-wizard-btn'));
    expect(useAppStore.getState()).toMatchObject({
      settingsDialogOpen: false,
      aboutDialogOpen: false,
      guideOpen: true,
      onboardingModalMode: 'full',
    });

    useAppStore.setState({ guideOpen: false, settingsDialogOpen: true, aboutDialogOpen: true });
    const aboutWhatsNewBtn = screen.getByTestId('about-open-whats-new-btn');
    expect(aboutWhatsNewBtn).toHaveTextContent('查看全功能速览');
    fireEvent.click(aboutWhatsNewBtn);
    expect(useAppStore.getState()).toMatchObject({
      settingsDialogOpen: false,
      aboutDialogOpen: false,
      guideOpen: true,
      onboardingModalMode: 'whats-new',
    });

    useAppStore.setState({ guideOpen: false, settingsDialogOpen: true, aboutDialogOpen: true });
    fireEvent.click(screen.getByTestId('about-open-showcase-tour-btn'));
    await waitFor(() => {
      expect(openShowcaseSandbox).toHaveBeenCalledTimes(2);
      expect(useAppStore.getState().settingsDialogOpen).toBe(false);
      expect(useAppStore.getState().aboutDialogOpen).toBe(false);
      expect(useTourStore.getState().active).toBe(true);
    });

    // 3. CommandRegistry includes guide, whatsNewGuide, showcaseTour in zh-CN & en-US
    const reopenSpy = vi.fn();
    const zhCmds = buildCommandRegistry({
      t: (key) => translate('zh-CN', key),
      openSettings: () => {},
      openAbout: () => {},
      reopenFullOnboarding: reopenSpy,
      checkForUpdate: () => {},
      toggleProjectTree: () => {},
      toggleBottomPanel: () => {},
      newProject: () => {},
      openProject: () => {},
      saveFile: () => {},
      closeFile: () => {},
      reopenClosed: () => {},
    });
    const zhGuideCmd = zhCmds.find((c) => c.id === 'guide');
    const zhWhatsNewCmd = zhCmds.find((c) => c.id === 'whatsNewGuide');
    expect(zhGuideCmd?.label).not.toMatch(/^guide\./);
    expect(zhWhatsNewCmd?.label).toBe('打开全功能速览（新版导览）');
    expect(zhWhatsNewCmd?.aliases?.some((a) => fuzzyMatch('全功能速览', a) >= 0)).toBe(true);
    expect(zhWhatsNewCmd?.aliases?.some((a) => fuzzyMatch('whats new', a) >= 0)).toBe(true);

    zhGuideCmd!.handler();
    expect(reopenSpy).toHaveBeenCalledTimes(1);

    // Default whatsNewGuide handler opens whats-new mode and dismisses any active tour
    expect(useTourStore.getState().active).toBe(true);
    zhWhatsNewCmd!.handler();
    expect(useTourStore.getState().active).toBe(false);
    expect(useAppStore.getState()).toMatchObject({
      guideOpen: true,
      onboardingModalMode: 'whats-new',
    });

    const enCmds = buildCommandRegistry({
      t: (key) => translate('en-US', key),
      openSettings: () => {},
      openAbout: () => {},
      openGuide: () => {},
      checkForUpdate: () => {},
      toggleProjectTree: () => {},
      toggleBottomPanel: () => {},
      newProject: () => {},
      openProject: () => {},
      saveFile: () => {},
      closeFile: () => {},
      reopenClosed: () => {},
    });
    const enWhatsNewCmd = enCmds.find((c) => c.id === 'whatsNewGuide');
    expect(enWhatsNewCmd?.label).toBe('Open Feature Overview (What’s New)');
    expect(enWhatsNewCmd?.label).not.toMatch(/^guide\./);
  });

  it('Wave 13B A5: merges all structured disk .closure/showcase-replay.json fields (personas objects, outlineCheck, kMinusOneDrawer, llmlintScan, readerAudit, wordDiff)', async () => {
    const diskReplay = {
      schemaVersion: 1,
      chapterTitle: '第 3 章 · 磁盘实录钟楼',
      zeroCostNotice: '磁盘零计费声明 · 实测验证',
      personas: {
        closure_engineer: {
          id: 'closure_engineer',
          name: '可露希尔·磁盘版',
          badge: '总工实测徽章',
          greeting: '来自磁盘 JSON 的可露希尔午休复盘！',
        },
        neko_liuli: {
          id: 'neko_liuli',
          name: '琉璃·磁盘版',
          badge: '五感运镜实测',
          greeting: '来自磁盘 JSON 的琉璃午休复盘喵！',
        },
      },
      outlineCheck: {
        title: '11 维细纲体检 · 磁盘通过',
        scoreSummary: '11 / 11 维磁盘绿灯',
        dimensions: [
          { key: 'pov', label: '磁盘限知锁', verdict: 'pass', note: '磁盘视角核验通过。' },
        ],
      },
      kMinusOneDrawer: {
        title: 'k-1 磁盘抽屉锁',
        lockedBaselineLabel: '磁盘第 2 章末基线说明',
        includedFacts: ['磁盘已收录事实 A'],
        shieldedFutureAndPrivateFacts: ['磁盘已屏蔽剧透 B'],
      },
      llmlintScan: {
        title: 'llmlint 磁盘扫描 · 0 命中',
        slopCount: 0,
        protectedDialogueSpans: 9,
        summary: '磁盘扫描 9 处对白全部受保护。',
      },
      readerAudit: {
        title: '8 维读者细审 · 磁盘优良',
        overallVerdict: 'ready',
        highlights: [
          {
            dimension: '磁盘潜台词',
            verdict: '优',
            citation: '“磁盘实录引文句子”',
            comment: '磁盘评语说明',
          },
        ],
      },
      wordDiff: {
        title: '词级 LCS 磁盘润色卡',
        filePath: 'chapters/ch03.md',
        commitFrom: 'v2',
        commitTo: 'v3',
        changes: [
          {
            label: '磁盘润色项',
            before: '分针尖端挂着一点残留的霜迹。',
            after: '分针尖端凝着一层极薄的白霜。',
            rationale: '磁盘润色理由',
          },
        ],
      },
    };

    (window.closureDesktop as Record<string, unknown>).fs.readFile = vi
      .fn()
      .mockResolvedValue(JSON.stringify(diskReplay));
    useAppStore.setState({
      currentProject: {
        path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
        name: '魔法少女米浴',
        type: 'novel',
        projectId: '00000',
        isSandboxShowcase: true,
      } as never,
    });

    render(
      <ClosureFluentProvider>
        <ShowcaseReplayPanel />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('replay-chapter-label')).toHaveTextContent(
        '第 3 章 · 磁盘实录钟楼',
      );
    });
    expect(screen.getByTestId('replay-zero-cost-notice')).toHaveTextContent(
      '磁盘零计费声明 · 实测验证',
    );
    expect(screen.getByTestId('replay-companion-bubble')).toHaveTextContent(
      '来自磁盘 JSON 的可露希尔午休复盘！',
    );
    expect(screen.getByTestId('replay-card-11d')).toHaveTextContent('11 / 11 维磁盘绿灯');
    expect(screen.getByTestId('replay-card-11d')).toHaveTextContent('磁盘限知锁');
    expect(screen.getByTestId('replay-card-11d').querySelector('svg')).not.toBeNull();
    expect(screen.getByTestId('replay-card-k1')).toHaveTextContent('磁盘已收录事实 A');
    expect(screen.getByTestId('replay-card-k1')).toHaveTextContent('磁盘已屏蔽剧透 B');
    expect(screen.getByTestId('replay-card-lint')).toHaveTextContent('0 命中 · 9 处台词受保护');
    expect(screen.getByTestId('replay-card-lint')).toHaveTextContent('磁盘实录引文句子');
    expect(screen.getByTestId('replay-card-diff')).toHaveTextContent('词级 LCS 磁盘润色卡');
    expect(screen.getByTestId('replay-pure-diff-text')).toHaveTextContent('凝着一层极薄的白霜');

    fireEvent.click(screen.getByTestId('replay-persona-liuli'));
    expect(screen.getByTestId('replay-companion-bubble')).toHaveTextContent(
      '来自磁盘 JSON 的琉璃午休复盘喵！',
    );
    expect(screen.getByTestId('replay-pure-diff-text').textContent).not.toContain('喵');
  });

  it('Wave 13B A4 + Wave 12 P2-2: enforces sandbox readonly guardrails across WorldStatePanel, AssetsPanel, and ImageStudioEditor while exposing compact enhanced details jump', async () => {
    const sandboxProject = {
      path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel' as const,
      projectId: '00000',
      isSandboxShowcase: true,
    };

    const runManualTickSpy = vi.fn(async () => ({ ok: true }));
    const deleteTableSpy = vi.fn(async () => true);
    const importAssetsMock = vi.fn(async () => []);
    const requestImageStudioMock = vi.fn(async (req: { action: string }) => {
      if (req.action === 'open') {
        return {
          ok: true,
          view: {
            binding: { hostSessionId: 'h1', documentId: 'd1', closureProjectId: '00000' },
            revision: 1,
            projectRevision: 1,
            workbench: { activeTabId: 't1', tabs: [{ id: 't1', revision: 1 }] },
            media: [],
            usageTargets: [],
          },
        };
      }
      return { ok: true };
    });

    (window.closureDesktop as Record<string, unknown>).assets.importAssets = importAssetsMock;
    (window.closureDesktop as Record<string, unknown>).fs.readDirectory = vi.fn(async () => []);
    (window.closureDesktop as Record<string, unknown>).assets.listAssets = vi.fn(async () => []);
    (window.closureDesktop as Record<string, unknown>).imageStudio = {
      request: requestImageStudioMock,
    };
    (window.closureDesktop as Record<string, unknown>).worldSimV2 = {
      getDashboardState: vi.fn(async () => ({
        projectId: '00000',
        configuredAutonomyMode: 'undercurrent_auto',
        effectiveAutonomyMode: 'undercurrent_auto',
        isLegacySilentFallback: false,
        canRollbackLastTick: true,
        activeActorClocks: [],
        factionClocks: [],
        ripples: [],
        recentPatches: [],
        atlasOverlays: [],
        recentAuditLogs: [],
      })),
    };

    const op = {
      projectPath: sandboxProject.path,
      sessionId: 'sess-world-1',
      originalRequestId: 'req-world-42',
    };
    const refreshSourceUpdateSpy = vi.fn(async () => undefined);
    const origRunManualTick = useAppStore.getState().runManualTick;
    const origDeleteTable = useAppStore.getState().deleteWorldCustomTable;
    const origRefreshSourceUpdate = useAppStore.getState().refreshSourceUpdate;
    const origLoadWorldCustomTables = useAppStore.getState().loadWorldCustomTables;
    const origLoadWorldCustomTableDetail = useAppStore.getState().loadWorldCustomTableDetail;
    const origLoadWorldSimDashboard = useAppStore.getState().loadWorldSimDashboard;
    const origEnhancedRefresh = useEnhancedGenerationRuntimeStore.getState().refresh;
    try {
      useAppStore.setState({
        currentProject: sandboxProject as never,
        activePage: 'overview',
      });
      useEnhancedGenerationRuntimeStore.setState({ refresh: vi.fn(async () => undefined) });
      useAppStore.setState({
        worldActiveTab: 'undercurrent',
        worldSimDashboard: {
          projectId: '00000',
          configuredAutonomyMode: 'undercurrent_auto',
          effectiveAutonomyMode: 'undercurrent_auto',
          isLegacySilentFallback: false,
          canRollbackLastTick: true,
          activeActorClocks: [],
          factionClocks: [],
          ripples: [],
          recentPatches: [],
          atlasOverlays: [],
          recentAuditLogs: [],
        } as never,
        worldCustomTables: [
          {
            tableId: 'tbl-demo',
            rowCount: 1,
            def: {
              tableId: 'tbl-demo',
              name: '圣翠特夜雾结界同步率',
              category: 'rule_tracker',
              mode: 'singleton_kv',
              columns: [{ key: 'sync', label: '同步率', type: 'number' }],
            },
          },
        ] as never,
        selectedCustomTableId: 'tbl-demo',
        worldCustomTableDetailTableId: 'tbl-demo',
        worldCustomTableAsOfT: null,
        worldCustomTableDetailAsOfT: null,
        worldCustomTableDetail: {
          def: {
            tableId: 'tbl-demo',
            name: '圣翠特夜雾结界同步率',
            category: 'rule_tracker',
            mode: 'singleton_kv',
            columns: [{ key: 'sync', label: '同步率', type: 'number' }],
          },
          rows: [{ rowKey: 'main', values: { sync: 82 } }],
          recentDeltas: [],
        } as never,
        loadWorldCustomTables: vi.fn(async () => undefined) as never,
        loadWorldCustomTableDetail: vi.fn(async () => undefined) as never,
        loadWorldSimDashboard: vi.fn(async () => undefined) as never,
        runManualTick: runManualTickSpy as never,
        deleteWorldCustomTable: deleteTableSpy as never,
        sourceUpdatesChapterId: 'ch01',
        sourceUpdatesDetailOpen: false,
        sourceUpdatesMode: 'closed',
        sourceUpdatesView: { operation: op } as never,
        refreshSourceUpdate: refreshSourceUpdateSpy as never,
      });

      // 1. WorldStatePanel undercurrent & tables sandbox readonly guardrails
      const { container: worldContainer, unmount: unmountWorld } = render(
        <ClosureFluentProvider>
          <WorldStatePanel />
        </ClosureFluentProvider>,
      );

      expect(screen.getByTestId('world-state-sandbox-readonly-banner')).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole('tab', { name: translate('zh-CN', 'worldState.modeUndercurrent') }),
      );
      const runTickBtn = worldContainer.querySelector<HTMLButtonElement>(
        '[data-world-sim-run-tick="true"]',
      );
      expect(runTickBtn).not.toBeNull();
      fireEvent.click(runTickBtn!);
      expect(runManualTickSpy).not.toHaveBeenCalled();

      // Switch to System Tables tab (read-only browsing allowed; delete intercepted)
      fireEvent.click(
        screen.getByRole('tab', { name: translate('zh-CN', 'worldState.modeSystemTables') }),
      );
      act(() => {
        useAppStore.setState({
          worldCustomTables: [
            {
              tableId: 'tbl-demo',
              rowCount: 1,
              def: {
                tableId: 'tbl-demo',
                name: '圣翠特夜雾结界同步率',
                category: 'rule_tracker',
                mode: 'singleton_kv',
                columns: [{ key: 'sync', label: '同步率', type: 'number' }],
              },
            },
          ] as never,
          selectedCustomTableId: 'tbl-demo',
          worldCustomTableDetailTableId: 'tbl-demo',
          worldCustomTableAsOfT: null,
          worldCustomTableDetailAsOfT: null,
          worldCustomTableDetail: {
            def: {
              tableId: 'tbl-demo',
              name: '圣翠特夜雾结界同步率',
              category: 'rule_tracker',
              mode: 'singleton_kv',
              columns: [{ key: 'sync', label: '同步率', type: 'number' }],
            },
            rows: [{ rowKey: 'main', values: { sync: 82 } }],
            recentDeltas: [],
          } as never,
        });
      });
      expect(screen.getByTestId('world-sys-table-select')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('world-sys-delete-btn'));
      expect(deleteTableSpy).not.toHaveBeenCalled();

      // 2. Wave 12 P2-2: compact enhanced strip in WorldStatePanel shows budget/rating summary & opens operation task detail
      const goalRef = { operation: op, goalKey: 'world-extraction:ch03' };
      const scopeKey = enhancedRuntimeScopeKey({ kind: 'operation', operation: op });
      const refKey = enhancedRuntimeRefKey(goalRef);
      act(() => {
        useEnhancedGenerationRuntimeStore.setState({
          snapshots: {
            [scopeKey]: {
              status: 'available',
              refs: [refKey],
            },
          },
          entries: {
            [refKey]: {
              goal: {
                ref: goalRef,
                family: 'world-extraction',
                stage: 'resource-paused',
                completed: false,
                canContinue: true,
                reasonCode: 'budget-paused',
                publication: 'pending',
                revision: 1,
                budget: {
                  caps: { tokens: 10000 },
                  known: { tokens: 10000 },
                  held: {},
                  hasUnknown: false,
                  hasViolation: true,
                },
              } as never,
              ratings: {
                status: 'available',
                sources: [
                  {
                    observationId: 'obs-ch03',
                    sourceDomain: 'chapter-file',
                    sourceRef: 'ch03',
                    status: 'current',
                    complete: true,
                    sex: 'S0',
                    violence: 'V1',
                    rubric: 'closure-v1',
                    modalities: ['text'],
                    gaps: [],
                    observedAt: '2026-11-21T00:00:00Z',
                  },
                ],
                candidateSummaries: [],
              } as never,
              busy: null,
            },
          },
        });
      });
      fireEvent.click(
        screen.getByRole('tab', { name: translate('zh-CN', 'worldState.modeStateStream') }),
      );

      expect(screen.getByTestId('world-enhanced-compact-summary')).toBeInTheDocument();
      expect(screen.getByTestId('world-enhanced-budget-details-btn')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('world-enhanced-budget-details-btn'));
      expect(useAppStore.getState().activePage).toBe('writing');
      expect(useAppStore.getState().sourceUpdatesMode).toBe('batch');
      expect(useAppStore.getState().sourceUpdatesDetailOpen).toBe(true);
      expect(useAppStore.getState().sourceUpdatesChapterId).toBeNull();
      expect(refreshSourceUpdateSpy).toHaveBeenCalledTimes(1);
      unmountWorld();

      // 3. AssetsPanel sandbox readonly banner & import interception
      const { unmount: unmountAssets } = render(
        <ClosureFluentProvider>
          <AssetsPanel />
        </ClosureFluentProvider>,
      );
      expect(screen.getByTestId('assets-sandbox-readonly-banner')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'assets.import') }));
      expect(importAssetsMock).not.toHaveBeenCalled();
      unmountAssets();

      // 4. ImageStudioEditor sandbox readonly banner, save draft interception & 5-submode browsing
      render(
        <ClosureFluentProvider>
          <ImageStudioEditor />
        </ClosureFluentProvider>,
      );
      expect(screen.getByTestId('image-studio-sandbox-readonly-banner')).toBeInTheDocument();
      await waitFor(() =>
        expect(requestImageStudioMock).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'open' }),
        ),
      );
      fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'imageStudio.save') }));
      expect(requestImageStudioMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: 'workbench.commit' }),
      );
      // Switching submodes remains available for read-only browsing
      fireEvent.click(
        screen.getByRole('tab', {
          name: translate('zh-CN', 'imageStudio.workbench.submode.batch'),
        }),
      );
      expect(screen.getByTestId('vs-batch-queue-workspace')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('vs-propose-batch-btn'));
      expect(screen.queryByTestId('vs-batch-auth-dialog')).toBeNull();
    } finally {
      useEnhancedGenerationRuntimeStore.setState({ refresh: origEnhancedRefresh });
      useEnhancedGenerationRuntimeStore.getState().reset();
      useAppStore.setState({
        runManualTick: origRunManualTick,
        deleteWorldCustomTable: origDeleteTable,
        refreshSourceUpdate: origRefreshSourceUpdate,
        loadWorldCustomTables: origLoadWorldCustomTables,
        loadWorldCustomTableDetail: origLoadWorldCustomTableDetail,
        loadWorldSimDashboard: origLoadWorldSimDashboard,
        sourceUpdatesView: null,
        sourceUpdatesMode: 'closed',
        sourceUpdatesDetailOpen: false,
        sourceUpdatesChapterId: null,
      });
    }
  });

  it('Wave 13B review fixes: resolves relative showcase cover URLs, loads Atlas base image in demoReadOnly, locks WritingRulesPage/OutlineEditor in sandbox, and strips raw node IDs from CharacterGraph subtitles', async () => {
    const sandboxProject = {
      path: 'C:\\Temp\\showcase-sandbox\\magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel' as const,
      projectId: '00000',
      coverImage: 'assets/images/cover.webp',
      isSandboxShowcase: true,
    };

    // 1. OverviewPage + ProjectCard resolve relative `assets/images/cover.webp` against project.path
    useAppStore.setState({ currentProject: sandboxProject as never });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectDocumentHydrated: true,
      novelChapters: [],
      creativeFields: {
        outline: {
          story_type: '奇幻轻小说',
          main_goal: '守住旧钟楼前的清晨',
          phases: [{ id: 'p1', title: '第一卷 · 雨夜蓝蔷薇' }],
        },
      } as never,
    });
    const { container: overviewContainer, unmount: unmountOverview } = render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    const overviewImg = overviewContainer.querySelector<HTMLImageElement>('img.overview-cover-img');
    expect(overviewImg).not.toBeNull();
    expect(overviewImg?.getAttribute('src')).toBe(
      'orison-file:///C:/Temp/showcase-sandbox/magical-girl-rice-shower/assets/images/cover.webp?v=0',
    );
    unmountOverview();

    const { container: cardContainer, unmount: unmountCard } = render(
      <ClosureFluentProvider>
        <ProjectCard
          project={sandboxProject}
          typeLabel="小说"
          onOpen={vi.fn()}
          onMenuRequest={vi.fn()}
        />
      </ClosureFluentProvider>,
    );
    const cardImg = cardContainer.querySelector<HTMLImageElement>('img.projects-card-cover-img');
    expect(cardImg?.getAttribute('src')).toBe(
      'orison-file:///C:/Temp/showcase-sandbox/magical-girl-rice-shower/assets/images/cover.webp',
    );
    unmountCard();

    // 2. AtlasWorkspace in demoReadOnly (`isSandboxShowcase: true`) still calls readManagedImage
    const ws = createEmptyAtlas('00000');
    ws.domains.plane = {
      domainId: 'plane',
      version: 0,
      title: '学园平面',
      geometryKind: 'plane',
      dimension: 2,
      capabilities: {
        read: true,
        write: true,
        render: ['plane'],
        compute: ['geometry'],
        generate: [],
      },
      ruleRefs: [],
    };
    ws.frames.local = {
      frameId: 'local',
      version: 0,
      domainId: 'plane',
      spaceKind: 'schematic',
      unit: null,
      precision: 'schematic',
    };
    ws.maps['map-campus'] = {
      mapId: 'map-campus',
      version: 0,
      title: '圣翠特学园都市·守夜全域图',
      viewKind: 'region',
      domainId: 'plane',
      frameId: 'local',
      submapLinks: [],
      baseImageRef: 'asset-campus-map',
      baseImagePlacement: {
        schemaVersion: 1,
        frameId: 'local',
        origin: { x: 0, y: 0 },
        xAxis: { x: 800, y: 0 },
        yAxis: { x: 0, y: 450 },
      },
    };
    ws.layers.ground = {
      layerId: 'ground',
      version: 0,
      mapId: 'map-campus',
      title: '底图层',
      order: 0,
      visible: true,
      locked: false,
    };
    ws.assets['asset-campus-map'] = {
      assetId: 'asset-campus-map',
      version: 1,
      relativePath: 'maps/assets/campus-map.jpg',
      mediaType: 'image/jpeg',
      contentDigest: 'a'.repeat(64),
      byteSize: 4,
      origin: 'showcase-fixture',
    };
    const readManagedImageSpy = vi.fn(
      async (input: { mapId: string; revision: number; assetId: string }) => ({
        ...input,
        assetVersion: 1,
        contentDigest: 'a'.repeat(64),
        mediaType: 'image/jpeg',
        width: 1,
        height: 1,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      }),
    );
    const atlasSession = {
      sessionId: 'demo-atlas',
      projectId: '00000',
      projectPath: sandboxProject.path,
      actorId: 'demo-author',
    };
    const atlasReadResult = { session: atlasSession, workspace: ws, sourceRevision: 'rev-1' };
    (window.closureDesktop as Record<string, unknown>).atlas = {
      open: vi.fn(async () => atlasReadResult),
      read: vi.fn(async () => atlasReadResult),
      readManagedImage: readManagedImageSpy,
      execute: vi.fn(async () => {
        throw new Error('blocked in sandbox');
      }),
      reconcile: vi.fn(async () => ({ status: 'not-found' })),
      generate: vi.fn(async () => {
        throw new Error('blocked');
      }),
      adoptGeneration: vi.fn(async () => {
        throw new Error('blocked');
      }),
      query: vi.fn(async () => ({})),
      sceneReadback: vi.fn(async () => {
        throw new Error('blocked');
      }),
      bindingTargets: vi.fn(async () => ({
        sourceRevision: 'rev-1',
        mapRevision: ws.revision,
        items: [],
        completeness: 'complete',
      })),
      resolveEntry: vi.fn(async (input: { requestId: string; target: unknown }) => ({
        requestId: input.requestId,
        target: input.target,
        sourceRevision: 'rev-1',
        mapRevision: ws.revision,
        status: 'unmapped',
        matches: [],
      })),
      contextOptions: vi.fn(async () => ({
        projectId: '00000',
        sourceRevision: 'rev-1',
        mapRevision: ws.revision,
        optionsRevision: 'opts-1',
        horizons: [{ id: 'whole', kind: 'whole-book-author-plan' }],
        times: [{ id: 'unknown', kind: 'unknown', reason: 'demo' }],
        viewpoints: [{ id: 'reader', kind: 'reader' }],
        completeness: 'complete',
        diagnostics: [],
        sourceVersions: [],
      })),
      selectContext: vi.fn(async () => ({
        selectionId: 'sel-1',
        contextRevision: 'rev-1',
        scope: { projectId: '00000' },
      })),
      readQualified: vi.fn(async () => ({
        selected: { selectionId: 'sel-1', contextRevision: 'rev-1', scope: { projectId: '00000' } },
        page: {
          revision: ws.revision,
          evaluatedScope: { projectId: '00000' },
          items: [],
          completeness: 'complete',
          diagnostics: [],
          sourceVersions: [],
        },
      })),
      queryQualified: vi.fn(async () => ({
        selected: { selectionId: 'sel-1', contextRevision: 'rev-1', scope: { projectId: '00000' } },
        value: {},
      })),
      sceneQualified: vi.fn(async () => ({
        selected: { selectionId: 'sel-1', contextRevision: 'rev-1', scope: { projectId: '00000' } },
        scene: {
          revision: ws.revision,
          mapRevision: ws.revision,
          evaluatedScope: { projectId: '00000' },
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
      })),
      saveArchive: vi.fn(async () => ({ status: 'cancelled' })),
      savePng: vi.fn(async () => ({ status: 'cancelled' })),
      openArchive: vi.fn(async () => ({ status: 'cancelled' })),
      chooseBaseImage: vi.fn(async () => ({ status: 'cancelled' })),
      readPreviewImage: vi.fn(async () => {
        throw new Error('blocked');
      }),
      discardPreview: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const { unmount: unmountAtlas } = render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );
    await waitFor(() =>
      expect(readManagedImageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          mapId: 'map-campus',
          assetId: 'asset-campus-map',
        }),
      ),
    );
    // #913: AtlasReadingPanel is not mounted when qualifiedAuditOpen is false, so no phantom unavailable warning renders
    expect(screen.queryByText(translate('zh-CN', 'atlas.reading.unavailable'))).toBeNull();
    unmountAtlas();

    // 3. WritingRulesPage shows sandbox readonly banner & blocks saveProjectWritingRules
    const saveRulesMock = vi.fn(async () => ({ ok: true }));
    const writeFileMock = vi.fn(async () => ({ ok: true }));
    (window.closureDesktop as Record<string, unknown>).setting.saveWritingRules = saveRulesMock;
    (window.closureDesktop as Record<string, unknown>).fs.writeFile = writeFileMock;
    const { unmount: unmountRules } = render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('writing-rules-sandbox-readonly-banner')).toBeInTheDocument();
    const distSelect =
      screen.getByTestId('book-distribution-select').querySelector('select') ??
      (screen.getByTestId('book-distribution-select') as HTMLSelectElement);
    fireEvent.change(distSelect, { target: { value: 'dual_track_hybrid' } });
    fireEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'writingRulesStudio.page.resetDefaultBtn'),
      }),
    );
    expect(saveRulesMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
    unmountRules();

    // 4. OutlineEditor shows sandbox readonly banner, locks textareas & avoids local drift
    const origUpdateField = useAppStore.getState().updateField;
    const updateFieldSpy = vi.fn();
    try {
      useAppStore.setState({
        updateField: updateFieldSpy as never,
        viewMode: 'grid',
      });
      const { unmount: unmountOutline } = render(
        <ClosureFluentProvider>
          <OutlineEditor />
        </ClosureFluentProvider>,
      );
      expect(screen.getByTestId('outline-sandbox-readonly-banner')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('outline-mode-grid-btn'));
      const storyTypeInput = document.getElementById(
        'outline-core-story-type',
      ) as HTMLTextAreaElement;
      expect(storyTypeInput).not.toBeNull();
      expect(storyTypeInput.readOnly).toBe(true);
      fireEvent.change(storyTypeInput, { target: { value: '被沙盒改写' } });
      expect(storyTypeInput.value).toBe('奇幻轻小说');
      expect(updateFieldSpy).not.toHaveBeenCalled();
      unmountOutline();
    } finally {
      useAppStore.setState({ updateField: origUpdateField });
    }

    // 5. CharacterGraph subtitle builder extracts clean occupation/faction and never leaks card-node IDs
    expect(
      buildCharacterGraphSubtitle({
        basics: {
          occupation: '园艺委员 / 第七席守夜人',
          faction: '圣翠特学园',
          functionalRole: '主角',
        },
      }),
    ).toBe('园艺委员 / 第七席守夜人 · 圣翠特学园');
    expect(
      buildCharacterGraphSubtitle({
        basics: { occupation: 'card-node:char-rice-shower', faction: '圣翠特学园' },
      }),
    ).toBe('圣翠特学园');
    expect(buildCharacterGraphSubtitle({ basics: {} })).toBeUndefined();
  });

  it('M-P1-24 / M-P1-25 / M-P1-27: awaits projectDocumentHydrated before starting tour, hides cutout hint when cutout is null, suppresses Milestone A on blank project, and renders showcase Overview in clean readonly mode', async () => {
    // 1. M-P1-24: when hydration bridge exists, openShowcaseAndStartTour waits for projectDocumentHydrated === true
    let resolveLoadDoc!: (v: unknown) => void;
    (window.closureDesktop as Record<string, Record<string, unknown>>).project.loadProjectDocument =
      vi.fn(
        () =>
          new Promise((r) => {
            resolveLoadDoc = r;
          }),
      );
    useAppStore.setState({
      guideOpen: true,
      onboardingModalMode: 'full',
      projectDocumentHydrated: false,
    });
    const startPromise = useTourStore.getState().openShowcaseAndStartTour();
    await new Promise((r) => setTimeout(r, 20));
    expect(useTourStore.getState().active).toBe(false);
    act(() => {
      useAppStore.setState({ projectDocumentHydrated: true });
    });
    expect(await startPromise).toBe(true);
    resolveLoadDoc(null);
    expect(useTourStore.getState().active).toBe(true);

    // 2. M-P1-24: SpotlightTourOverlay never claims "click inside spotlight" when cutout === null
    useTourStore.setState({ active: true, stepIndex: 0 });
    const { unmount: unmountOverlay } = render(
      <ClosureFluentProvider>
        <SpotlightTourOverlay />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('spotlight-cutout-hole')).toBeNull();
    expect(screen.queryByTestId('spotlight-tour-hint')).toBeNull();
    unmountOverlay();
    useTourStore.setState({ active: false, stepIndex: 0 });

    // 3. M-P1-25: Blank regular project (title only, zero premise/outline/chapters) suppresses Milestone A banner
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      projectDocumentHydrated: true,
      currentProject: {
        path: 'C:/Author/BrandNewBook',
        name: '全新空白新书',
        type: 'novel',
        projectId: '30001',
      } as never,
      creativeFields: {},
      novelChapters: [],
      visualDirectorPlan: null,
      visualDirectorPolicy: 'auto_propose',
    });
    const { unmount: unmountBlank } = render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('overview-cover-director-hint')).toBeNull();
    // Setup deck defaults to collapsed on Overview first screen
    expect(screen.getByTestId('overview-deck-toggle-btn')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    unmountBlank();

    // 4. M-P1-27: Showcase readonly Overview renders full readable typography without textarea resize handle or dead add inputs, and auto-expands on Tour Step 1
    useAppStore.setState({
      currentProject: {
        path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
        name: '魔法少女米浴',
        logline: '当旧钟楼指针停在十一点五十分，圣翠特学园的秘密夜战才刚刚开始。',
        synopsis: '白昼她是温驯内向的园艺委员，夜幕下她是背负厄运传说的守夜人蓝蔷薇。',
        type: 'novel',
        projectId: '00000',
        isSandboxShowcase: true,
      } as never,
    });
    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: {
        creative_brief: {
          rawRequirement: '',
          core_selling_point: '双生马甲下的旧钟楼停摆怪谈与公平反转悬疑',
          structure_pattern: 'webnovel-lotus',
          selling_point_keywords: ['双生马甲', '钟楼怪谈'],
          genre_tags: ['奇幻', '轻小说'],
          commitments: [],
        },
        world_setting: { world_constitution: ['魔法必有等价代价'] },
        outline: { phases: [{ id: 'p1', title: '第一卷', estimated_chapters: 20 }] },
      } as never,
    });
    useTourStore.setState({ active: true, stepIndex: 0 });
    const { container: showcaseContainer, unmount: unmountShowcase } = render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('overview-deck-toggle-btn')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('overview-logline-readonly')).toHaveTextContent('十一点五十分');
    expect(screen.getByTestId('overview-synopsis-readonly')).toHaveTextContent('守夜人蓝蔷薇');
    expect(showcaseContainer.querySelector('textarea.overview-synopsis-input')).toBeNull();
    expect(screen.getByTestId('compass-selling-point-readonly')).toHaveTextContent('公平反转悬疑');
    expect(screen.getByTestId('compass-pattern-readonly')).toBeInTheDocument();
    expect(showcaseContainer.querySelector('.overview-compass__keyword-add')).toBeNull();
    unmountShowcase();
  });

  it('localizes ShowcaseSandboxBanner across all 10 locales without Simplified Chinese leakage', async () => {
    const sandboxProject = {
      path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
      name: '魔法少女米浴',
      type: 'novel' as const,
      projectId: '00000',
      isSandboxShowcase: true,
    };
    const cases: ReadonlyArray<{ locale: string; titleSnippet: string; exitSnippet: string }> = [
      {
        locale: 'ja-JP',
        titleSnippet: '仮想デモサンドボックス',
        exitSnippet: '終了して作品を作成',
      },
      {
        locale: 'de-DE',
        titleSnippet: 'Virtuelle Demo-Sandbox',
        exitSnippet: 'Beenden & Werk anlegen',
      },
      { locale: 'ru-RU', titleSnippet: 'Демо-песочница', exitSnippet: 'Выйти и создать проект' },
      { locale: 'ko-KR', titleSnippet: '가상 데모 샌드박스', exitSnippet: '종료 후 작품 만들기' },
      { locale: 'es-ES', titleSnippet: 'Sandbox de demo', exitSnippet: 'Salir y crear obra' },
      { locale: 'fr-FR', titleSnippet: 'Bac à sable démo', exitSnippet: 'Quitter et créer' },
      { locale: 'pt-BR', titleSnippet: 'Sandbox de Demo', exitSnippet: 'Sair e criar obra' },
      { locale: 'zh-TW', titleSnippet: '虛擬示範專案', exitSnippet: '離開並建立我的作品' },
    ];

    for (const item of cases) {
      await loadLocale(item.locale);
      useAppStore.setState({
        resolvedLocale: item.locale,
        currentProject: sandboxProject as never,
      });
      const { unmount } = render(
        <ClosureFluentProvider>
          <ShowcaseSandboxBanner />
        </ClosureFluentProvider>,
      );
      const banner = screen.getByTestId('showcase-sandbox-banner');
      expect(banner).toHaveTextContent(item.titleSnippet);
      expect(screen.getByTestId('sandbox-exit-create-btn')).toHaveTextContent(item.exitSnippet);
      expect(banner.textContent).not.toContain('虚拟示范工程');
      expect(banner.textContent).not.toContain('退出并创建我的作品');
      unmount();
    }
  });
});
