import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import {
  BOTTOM_PANEL_HEIGHT_DEFAULT,
  BOTTOM_PANEL_HEIGHT_MAX,
  BOTTOM_PANEL_HEIGHT_MIN,
} from '../src/shared/constants';
import { useBottomPanelResize } from '../src/shared/hooks/usePanelResize';
import { useGlobalShortcuts } from '../src/shared/hooks/useGlobalShortcuts';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import {
  createRecentProjectsSlice,
  type RecentProjectsSlice,
} from '../src/shared/store/recentProjectsSlice';
import {
  PALETTE_MOTION_FALLBACK_MS,
  useCommandPaletteLifecycle,
} from '../src/features/command-palette/useCommandPaletteLifecycle';
import { CommandPalette } from '../src/features/command-palette/CommandPalette';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useBottomPanelMaximizedStore } from '../src/features/bottom-panel/useBottomPanelLayout';
import { BottomPanel } from '../src/features/bottom-panel/BottomPanel';
import { useAppStore } from '../src/shared/store/appStore';

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) =>
  readFileSync(resolve(here, '../src', rel), 'utf8')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');

function wrapFluent(node: React.ReactElement) {
  return <FluentProvider theme={webLightTheme}>{node}</FluentProvider>;
}

function PaletteLifecycleHarness({ onOpen }: { onOpen?: () => void }) {
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useCommandPaletteLifecycle({
    open,
    mode: 'commands',
    onClose: () => setOpen(false),
    inputRef,
  });
  useGlobalShortcuts({
    'Shift+p': () => {
      if (open) setOpen(false);
      else {
        onOpen?.();
        setOpen(true);
      }
    },
  });
  return (
    <div>
      <button type="button" data-testid="palette-trigger" onClick={() => setOpen(true)}>
        Open
      </button>
      <button type="button" data-testid="outside-btn">
        Outside
      </button>
      {open && (
        <div className="cmd-palette" role="dialog" aria-modal="true" data-testid="palette-surface">
          <input ref={inputRef} data-testid="palette-input" />
        </div>
      )}
    </div>
  );
}

function RealCommandPaletteHarness() {
  useGlobalShortcuts({
    'Shift+p': () => {
      const s = useAppStore.getState();
      if (s.paletteOpen && s.paletteMode === 'commands') s.closePalette();
      else s.openPalette('commands');
    },
  });
  return (
    <ClosureFluentProvider>
      <button type="button" data-testid="real-palette-trigger">
        Open Palette Trigger
      </button>
      <CommandPalette />
    </ClosureFluentProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  useModalStackStore.setState({ entries: [] });
  useBottomPanelMaximizedStore.setState({ maximized: false });
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Wave 1 Slice W1-A shell & chrome fixes', () => {
  it('P0-1: native materials give .projects-page a high-opacity protective fill', () => {
    const css = readSrc('shared/styles/materials.css');
    expect(css).toContain(
      'html:is([data-material="mica"], [data-material="mica-alt"], [data-material="acrylic"], [data-material="vibrancy"]):not([data-wallpaper]):not([data-transparency="off"]) .projects-page { background: color-mix(in srgb, var(--material-sim-base) 92%, transparent); }',
    );
    expect(css).toContain(
      'html[data-material="simulated"]:not([data-wallpaper]):not([data-transparency="off"]) :is(.projects-page, .workspace-shell) { background: transparent; }',
    );
  });

  it('P0-4: recentProjectsSlice filters and self-heals showcase 00000 entries', () => {
    localStorage.setItem(
      'closure_recent_projects',
      JSON.stringify([
        { name: 'Showcase', path: '/showcase', projectId: '00000', isSandboxShowcase: true },
        { name: 'My Novel', path: '/novels/my-novel', projectId: 'novel-1' },
      ]),
    );
    const store = create<RecentProjectsSlice>()(createRecentProjectsSlice);
    expect(store.getState().recentProjects.map((p) => p.projectId)).toEqual(['novel-1']);
    const persisted = JSON.parse(localStorage.getItem('closure_recent_projects') || '[]');
    expect(persisted.map((p: { projectId?: string }) => p.projectId)).toEqual(['novel-1']);

    store.getState().addRecentProject({
      name: 'Showcase',
      path: '/showcase-2',
      projectId: '00000',
      isSandboxShowcase: true,
    });
    expect(store.getState().recentProjects).toHaveLength(1);

    store.getState().replaceRecentProjects([
      { name: 'Showcase', path: '/showcase-3', projectId: '00000' },
      { name: 'Second Book', path: '/novels/second', projectId: 'novel-2' },
    ]);
    expect(store.getState().recentProjects.map((p) => p.projectId)).toEqual(['novel-2']);

    const subSrc = readSrc('shared/store/projectSubscription.ts');
    expect(subSrc).toContain(
      'if (!isShowcaseSandboxProject(project)) state.addRecentProject(project);',
    );
  });

  it('P0-5: CommandPalette closes on Escape outside input, restores focus, and toggles on 3x Ctrl+Shift+P', () => {
    render(<PaletteLifecycleHarness />);
    const trigger = screen.getByTestId('palette-trigger');
    const outside = screen.getByTestId('outside-btn');
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByTestId('palette-surface')).toBeInTheDocument();

    outside.focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('palette-surface')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('palette-surface')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
    expect(screen.queryByTestId('palette-surface')).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('palette-surface')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('palette-surface')).not.toBeInTheDocument();
    expect(useModalStackStore.getState().entries).toHaveLength(0);
  });

  it('P0-5: real <CommandPalette /> unmounts surface & backdrop across 3x Ctrl+Shift+P -> Escape loops in hidden document and restores trigger focus', () => {
    const hiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: null,
      paletteOpen: false,
      paletteMode: 'commands',
      settingsDialogOpen: false,
      newProjectDialogOpen: false,
      exportDialogOpen: false,
      guideOpen: false,
    });
    try {
      render(<RealCommandPaletteHarness />);
      const trigger = screen.getByTestId('real-palette-trigger');
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      for (let round = 0; round < 3; round++) {
        fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(1);
        expect(document.querySelectorAll('.cmd-palette-backdrop')).toHaveLength(1);
        expect(document.querySelector<HTMLElement>('.cmd-palette')?.style.opacity).not.toBe('0');

        fireEvent.keyDown(window, { key: 'Escape' });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(0);
        expect(document.querySelectorAll('.cmd-palette-backdrop')).toHaveLength(0);
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
        expect(document.activeElement).toBe(trigger);
        expect(useModalStackStore.getState().entries).toHaveLength(0);
      }
    } finally {
      if (hiddenDesc) Object.defineProperty(document, 'hidden', hiddenDesc);
      else delete (document as unknown as { hidden?: boolean }).hidden;
    }
  });

  it('P0-5: real <CommandPalette /> forces stalled WAAPI enter/exit animations to finish in visible document across 3x Ctrl+Shift+P -> Escape loops', async () => {
    vi.useFakeTimers();
    const hiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    const activeAnims = new WeakMap<Element, Set<Animation>>();
    const origAnimate = Element.prototype.animate;
    const origGetAnimations = Element.prototype.getAnimations;
    const finishSpy = vi.fn();

    Element.prototype.animate = function mockStalledAnimate() {
      let set = activeAnims.get(this);
      if (!set) {
        set = new Set();
        activeAnims.set(this, set);
      }
      const anim: Partial<Animation> = {
        playState: 'running',
        pending: false,
        onfinish: null,
        oncancel: null,
        persist() {},
        finish() {
          finishSpy();
          if (this.playState === 'finished') return;
          (this as { playState: AnimationPlayState }).playState = 'finished';
          set?.delete(this as Animation);
          this.onfinish?.call(this as Animation, {} as AnimationPlaybackEvent);
        },
        cancel() {
          (this as { playState: AnimationPlayState }).playState = 'idle';
          set?.delete(this as Animation);
          this.oncancel?.call(this as Animation, {} as AnimationPlaybackEvent);
        },
      };
      set.add(anim as Animation);
      return anim as Animation;
    };
    Element.prototype.getAnimations = function mockGetAnimations() {
      return [...(activeAnims.get(this) ?? [])];
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: null,
      paletteOpen: false,
      paletteMode: 'commands',
      settingsDialogOpen: false,
      newProjectDialogOpen: false,
      exportDialogOpen: false,
      guideOpen: false,
    });

    try {
      render(<RealCommandPaletteHarness />);
      const trigger = screen.getByTestId('real-palette-trigger');
      trigger.focus();

      for (let round = 0; round < 3; round++) {
        act(() => {
          fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
        });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(1);
        await act(async () => {
          vi.advanceTimersByTime(PALETTE_MOTION_FALLBACK_MS + 10);
          await Promise.resolve();
        });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(1);

        act(() => {
          fireEvent.keyDown(window, { key: 'Escape' });
        });
        await act(async () => {
          vi.advanceTimersByTime(PALETTE_MOTION_FALLBACK_MS + 10);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(0);
        expect(document.querySelectorAll('.cmd-palette-backdrop')).toHaveLength(0);
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
        expect(document.activeElement).toBe(trigger);
        expect(useModalStackStore.getState().entries).toHaveLength(0);
      }
      expect(finishSpy).toHaveBeenCalled();
    } finally {
      Element.prototype.animate = origAnimate;
      Element.prototype.getAnimations = origGetAnimations;
      if (hiddenDesc) Object.defineProperty(document, 'hidden', hiddenDesc);
      else delete (document as unknown as { hidden?: boolean }).hidden;
      vi.useRealTimers();
    }
  });

  it('P0-6: topbar.css allocates 3 grid rows + symmetric footer pad, TopBar clears menu on modal, ExportDialog has close action', () => {
    const topbarCss = readSrc('shared/styles/layout/topbar.css');
    expect(topbarCss).toContain('grid-template-rows: auto minmax(0, 1fr) auto;');
    expect(topbarCss).toContain('padding: var(--space-lg) var(--closure-dialog-pad);');

    const topbarSrc = readSrc('features/top-bar/TopBar.tsx');
    expect(topbarSrc).toContain('useModalStackStore');
    expect(topbarSrc).toContain('setOpenMenu(null)');

    const exportSrc = readSrc('shared/components/ExportDialog.tsx');
    expect(exportSrc).toContain("aria-label={t('fluent.close')}");
    expect(exportSrc).toContain('icon={<FluentIcon name="close" />}');
  });

  it('P0-7: AppDrawer avoids TopBar/StatusBar with no focus-visible outline and StyleLearningDrawer never renders -0', () => {
    const shellsCss = readSrc('shared/components/shells/shells.css');
    expect(shellsCss).toContain('top: var(--closure-topbar-height, 38px);');
    expect(shellsCss).toContain(
      'body:has(.status-bar) .closure-app-drawer-root { bottom: var(--closure-statusbar-height, 24px); }',
    );
    expect(shellsCss).toContain(
      '.closure-app-drawer.closure-app-drawer:focus, .closure-app-drawer.closure-app-drawer:focus-visible { outline: none; }',
    );

    const drawerSrc = readSrc('features/cocreation/StyleLearningDrawer.tsx');
    expect(drawerSrc).toContain('{-Math.max(0, Math.round(profile.avgSlopScoreReduction)) || 0}');
    expect(String(-Math.max(0, Math.round(0)) || 0)).toBe('0');
    expect(String(-Math.max(0, Math.round(4.4)) || 0)).toBe('-4');
  });

  it('P0-8: BottomPanel uses docked height defaults, ResizeHandle hook, and maximize/restore toggle', () => {
    expect(BOTTOM_PANEL_HEIGHT_DEFAULT).toBe(260);
    expect(BOTTOM_PANEL_HEIGHT_MIN).toBe(140);
    expect(BOTTOM_PANEL_HEIGHT_MAX).toBe(600);
    expect(typeof useBottomPanelResize).toBe('function');

    const motionCss = readSrc('shared/components/motion/motion-components.css');
    expect(motionCss).toContain('height: min(var(--closure-bottom-panel-height, 260px), 65%);');
    expect(motionCss).toContain('.closure-bottom-panel-host--maximized');
    expect(motionCss).not.toContain(
      '.closure-bottom-panel-tab-content, .closure-bottom-panel-host { height: 100%; }',
    );

    const wsSrc = readSrc('widgets/layout/WorkspaceLayout.tsx');
    expect(wsSrc).toContain("aria-label={t('bottomPanel.resizeHandle')}");
    expect(wsSrc).toContain('--closure-bottom-panel-height');

    const { result } = renderHook(() => useBottomPanelResize());
    expect(typeof result.current).toBe('function');

    act(() => {
      useAppStore.setState({ activeBottomTab: 'output', outputEntries: [], bgTasks: [] });
    });
    render(wrapFluent(<BottomPanel />));
    const maxBtn = screen.getByTestId('bottom-panel-maximize-btn');
    const collapseBtn = screen.getByRole('button', { name: /收起|Collapse/i });
    expect(maxBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(maxBtn);
    expect(useBottomPanelMaximizedStore.getState().maximized).toBe(true);
    expect(maxBtn).toHaveAttribute('aria-pressed', 'true');
    const restorePath = maxBtn.querySelector('svg path')?.getAttribute('d');
    const collapsePath = collapseBtn.querySelector('svg path')?.getAttribute('d');
    expect(restorePath).toBeTruthy();
    expect(collapsePath).toBeTruthy();
    expect(restorePath).not.toBe(collapsePath);
    fireEvent.click(maxBtn);
    expect(useBottomPanelMaximizedStore.getState().maximized).toBe(false);
  });

  it('P0-9: collapsed .icon-rail-bottom stays clamped to 48px while keeping rightward hover reveal', () => {
    const sidebarCss = readSrc('shared/styles/layout/sidebar.css');
    expect(sidebarCss).not.toContain(
      '.icon-rail:not(.icon-rail--labelled) :is(.icon-rail-top, .icon-rail-bottom)',
    );
    expect(sidebarCss).toContain(
      '.icon-rail:not(.icon-rail--labelled) .icon-rail-bottom { width: 100%;',
    );
    expect(sidebarCss).toContain(
      '.icon-rail:not(.icon-rail--labelled) .icon-rail-bottom::before { left: 0; right: auto; width: 48px; }',
    );
    expect(sidebarCss).toContain('width: var(--nav-reveal-width);');
    expect(sidebarCss).toContain('border-radius: var(--radius-md);');
    expect(sidebarCss).toContain('var(--elevation-16)');
  });
});
