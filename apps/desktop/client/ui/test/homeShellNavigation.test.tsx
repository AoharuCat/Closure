import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { useAppStore } from '../src/shared/store/appStore';
import {
  createMaterialsSlice,
  MATERIALS_EVENT_DEBOUNCE_MS,
} from '../src/shared/store/materialsSlice';
import { createCraftSlice, CRAFT_EVENT_DEBOUNCE_MS } from '../src/shared/store/craftSlice';
import { createDeconSlice, DECON_EVENT_DEBOUNCE_MS } from '../src/shared/store/deconSlice';
import { buildCommandRegistry } from '../src/features/command-palette/commandRegistry';
import { HomeShell } from '../src/pages/home/HomeShell';
import { SideNav } from '../src/features/side-nav/SideNav';

vi.mock('../src/pages/home/globalPagesLazy', () => ({
  MaterialsPage: () => <div data-testid="mock-materials-page">Materials</div>,
  DeconPage: () => <div data-testid="mock-decon-page">Decon</div>,
  CraftPage: () => <div data-testid="mock-craft-page">Craft</div>,
}));

vi.mock('../src/pages/projects/ProjectsPage', () => ({
  ProjectsPage: () => <div data-testid="mock-projects-page">Projects</div>,
}));

describe('HomeShell navigation & global routing', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      currentProject: null,
      activePage: 'overview',
      homeSection: 'projects',
      navigationExpanded: true,
      resolvedLocale: 'en-US',
      settingsDialogOpen: false,
      recentProjects: [],
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    useAppStore.setState({
      currentProject: null,
      activePage: 'overview',
      homeSection: 'projects',
      navigationExpanded: true,
      settingsDialogOpen: false,
    } as any);
    delete (window as any).closureDesktop;
  });

  it('renders 4 top-level nav items, switches homeSection, and mounts no project chrome', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    render(<HomeShell />);

    expect(screen.getByTestId('home-nav-projects')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('mock-projects-page')).toBeInTheDocument();
    expect(document.querySelector('.workspace-agent-pane')).not.toBeInTheDocument();
    expect(document.querySelector('.workspace-sidebar')).not.toBeInTheDocument();
    expect(document.querySelector('.bottom-panel')).not.toBeInTheDocument();
    expect(document.querySelector('.status-bar')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('home-nav-materials'));
    expect(useAppStore.getState().homeSection).toBe('materials');
    expect(screen.getByTestId('home-nav-materials')).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByTestId('mock-materials-page')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('home-nav-decon'));
    expect(useAppStore.getState().homeSection).toBe('decon');
    expect(await screen.findByTestId('mock-decon-page')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('home-nav-craft'));
    expect(useAppStore.getState().homeSection).toBe('craft');
    expect(await screen.findByTestId('mock-craft-page')).toBeInTheDocument();
  });

  it('shares navigationExpanded between HomeShell and SideNav', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    const home = render(<HomeShell />);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse navigation' }));
    expect(useAppStore.getState().navigationExpanded).toBe(false);
    home.unmount();

    render(<SideNav labelled={false} />);
    expect(screen.getByRole('button', { name: 'Expand navigation' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand navigation' }));
    expect(useAppStore.getState().navigationExpanded).toBe(true);
  });

  it('routes navigateToGlobalOrWorkspacePage by project state and resets homeSection on close', async () => {
    useAppStore.getState().navigateToGlobalOrWorkspacePage('decon');
    expect(useAppStore.getState().homeSection).toBe('decon');
    expect(useAppStore.getState().activePage).toBe('overview');

    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p1', name: 'P1', path: '/p1', type: 'novel' },
      } as any);
    });
    await waitFor(() => expect(useAppStore.getState().homeSection).toBe('projects'));

    useAppStore.getState().navigateToGlobalOrWorkspacePage('craft');
    expect(useAppStore.getState().activePage).toBe('craft');
    expect(useAppStore.getState().homeSection).toBe('projects');

    // Simulate navigating while project closes back to bookshelf.
    act(() => {
      useAppStore.setState({ homeSection: 'materials', currentProject: null } as any);
    });
    await waitFor(() => expect(useAppStore.getState().homeSection).toBe('projects'));
  });

  it('gates materials, craft, and decon events on homeSection when no project is open', async () => {
    vi.useFakeTimers();
    const listMaterials = vi.fn(async () => []);
    const craftCardList = vi.fn(async () => []);
    const craftTermList = vi.fn(async () => []);
    const craftMergeReviewList = vi.fn(async () => []);
    const craftDistillStatus = vi.fn(async () => []);
    const deconList = vi.fn(async () => []);
    (window as any).closureDesktop = {
      assets: {
        listMaterials,
      },
      craft: {
        craftCardList,
        craftTermList,
        craftMergeReviewList,
        craftDistillStatus,
      },
      decon: {
        deconList,
      },
    };

    const setActivePage = vi.fn();
    const setHomeSection = vi.fn();
    const store = create<any>()((...a) => ({
      currentProject: null,
      activePage: 'materials',
      homeSection: 'projects',
      setActivePage,
      setHomeSection,
      ...createMaterialsSlice(...a),
      ...createCraftSlice(...a),
      ...createDeconSlice(...a),
    }));

    // Stale activePage='materials' must NOT pass gate when homeSection='projects'.
    store.setState({ materialsScope: 'global' });
    store
      .getState()
      .handleMaterialChanged({ scope: 'global', reason: 'imported', materialId: 'm1' });
    store.getState().handleCraftDistillProgress({
      materialId: 'm1',
      status: 'running',
      phase: 'extract',
    });
    vi.advanceTimersByTime(MATERIALS_EVENT_DEBOUNCE_MS + CRAFT_EVENT_DEBOUNCE_MS + 10);
    expect(listMaterials).not.toHaveBeenCalled();
    expect(store.getState().craftDistillProgress).toEqual({});

    // Switching homeSection to 'materials' unlocks materials + craft badges.
    store.setState({ homeSection: 'materials' });
    store
      .getState()
      .handleMaterialChanged({ scope: 'global', reason: 'imported', materialId: 'm1' });
    store.getState().handleCraftDistillProgress({
      materialId: 'm1',
      status: 'done',
    });
    vi.advanceTimersByTime(Math.max(MATERIALS_EVENT_DEBOUNCE_MS, CRAFT_EVENT_DEBOUNCE_MS) + 20);
    expect(listMaterials).toHaveBeenCalledTimes(1);
    expect(craftDistillStatus).toHaveBeenCalledTimes(1);

    // Null-project decon visibility + openDeconJob routes via setHomeSection.
    store.setState({ homeSection: 'decon', activePage: 'overview' });
    store.getState().handleDeconProgress({ jobId: 'j1', status: 'done' });
    vi.advanceTimersByTime(DECON_EVENT_DEBOUNCE_MS + 20);
    expect(deconList).toHaveBeenCalledTimes(1);

    store.getState().openDeconJob('j2');
    expect(setHomeSection).toHaveBeenCalledWith('decon');
    expect(setActivePage).not.toHaveBeenCalled();

    // Backward compat: omitting homeSection falls back to activePage.
    const legacyStore = create<any>()((...a) => ({
      currentProject: null,
      activePage: 'materials',
      ...createMaterialsSlice(...a),
    }));
    legacyStore.setState({ materialsScope: 'global' });
    legacyStore
      .getState()
      .handleMaterialChanged({ scope: 'global', reason: 'imported', materialId: 'm2' });
    vi.advanceTimersByTime(MATERIALS_EVENT_DEBOUNCE_MS + 20);
    expect(listMaterials).toHaveBeenCalledTimes(2);
  });

  it('filters buildCommandRegistry to global commands when hasProject is false', () => {
    const navigate = vi.fn();
    const cmds = buildCommandRegistry({
      hasProject: false,
      t: (k) => k,
      openSettings: vi.fn(),
      openAbout: vi.fn(),
      checkForUpdate: vi.fn(),
      toggleProjectTree: vi.fn(),
      toggleBottomPanel: vi.fn(),
      newProject: vi.fn(),
      openProject: vi.fn(),
      saveFile: vi.fn(),
      closeFile: vi.fn(),
      reopenClosed: vi.fn(),
      exportProject: vi.fn(),
      saveVersion: vi.fn(),
      navigate,
      showSidebar: vi.fn(),
      showWorkbench: vi.fn(),
    });
    const ids = cmds.map((c) => c.id);
    for (const allowed of [
      'page:projects',
      'page:materials',
      'page:decon',
      'page:craft',
      'newProject',
      'openProject',
      'settings',
      'showcaseTour',
    ]) {
      expect(ids).toContain(allowed);
    }
    for (const excluded of [
      'save',
      'saveVersion',
      'export',
      'closeTab',
      'reopenClosed',
      'workbench',
      'toggleTree',
      'toggleBottom',
      'sidebar:explorer',
      'page:writing',
      'page:overview',
      'page:world_map',
    ]) {
      expect(ids).not.toContain(excluded);
    }
  });
});
