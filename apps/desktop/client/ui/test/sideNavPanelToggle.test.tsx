/**
 * 侧栏开关契约：当前可见面板再次点击时收起，保留所选内容；
 * 关闭时点击任一面板打开，打开时点击其他面板切换内容。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SideNav } from '../src/features/side-nav/SideNav';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';

beforeEach(() => {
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
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: { projectId: 'p1', name: 'P', path: '/p', type: 'novel' },
  } as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('side-nav panel toggle-off', () => {
  it('repeated explorer click closes the tree and a new click opens it', async () => {
    useAppStore.setState({ projectTreeOpen: true, activeSidebarPanel: 'explorer' });
    render(
      <ClosureFluentProvider>
        <SideNav />
      </ClosureFluentProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Explorer' }));
    expect(useAppStore.getState().projectTreeOpen).toBe(false);
    expect(localStorage.getItem('closure_projectTreeOpen')).toBe('false');
    await userEvent.click(screen.getByRole('button', { name: 'Explorer' }));
    expect(useAppStore.getState().projectTreeOpen).toBe(true);
  });

  it('the revealed name is part of the same actionable button and page selection does not reopen files', async () => {
    useAppStore.setState({
      projectTreeOpen: false,
      activeSidebarPanel: 'explorer',
      activePage: 'overview',
    });
    render(
      <ClosureFluentProvider>
        <SideNav />
      </ClosureFluentProvider>,
    );
    const outline = screen.getByRole('button', { name: 'Outline' });
    await userEvent.click(outline.querySelector('.icon-rail-label')!);
    expect(useAppStore.getState().activePage).toBe('outline');
    expect(useAppStore.getState().projectTreeOpen).toBe(false);
    expect(outline).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Explorer' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it.each([
    ['search', 'Search'],
    ['timeline', 'Version history'],
    ['world', 'World State'],
  ] as const)(
    'opening and repeating %s closes the sidebar without switching to explorer',
    async (panel, label) => {
      useAppStore.setState({ projectTreeOpen: false, activeSidebarPanel: 'explorer' });
      render(
        <ClosureFluentProvider>
          <SideNav />
        </ClosureFluentProvider>,
      );
      const button = screen.getByRole('button', { name: label });
      await userEvent.click(button);
      expect(useAppStore.getState().projectTreeOpen).toBe(true);
      expect(useAppStore.getState().activeSidebarPanel).toBe(panel);
      await userEvent.click(button);
      expect(useAppStore.getState().projectTreeOpen).toBe(false);
      expect(useAppStore.getState().activeSidebarPanel).toBe(panel);
      expect(button).toHaveAttribute('aria-pressed', 'false');
      await userEvent.click(button);
      expect(useAppStore.getState().projectTreeOpen).toBe(true);
      expect(useAppStore.getState().activeSidebarPanel).toBe(panel);
    },
  );

  it('clicking an unlit panel selects it', async () => {
    useAppStore.setState({ projectTreeOpen: true, activeSidebarPanel: 'search' } as never);
    render(
      <ClosureFluentProvider>
        <SideNav />
      </ClosureFluentProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Version history' }));
    expect(useAppStore.getState().activeSidebarPanel).toBe('timeline');
  });

  it('hidden sidebar does not toggle the stale active panel', async () => {
    useAppStore.setState({ projectTreeOpen: false, activeSidebarPanel: 'search' } as never);
    render(
      <ClosureFluentProvider>
        <SideNav />
      </ClosureFluentProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(useAppStore.getState().activeSidebarPanel).toBe('search');
  });

  it('exits fullscreen workbench when clicking a page item in SideNav', async () => {
    useAppStore.setState({
      agentPanelOpen: true,
      agentExpanded: true,
      activePage: 'overview',
      mainView: 'page',
    } as never);
    render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Outline' }));
    expect(useAppStore.getState().activePage).toBe('outline');
    expect(useAppStore.getState().agentExpanded).toBe(false);
    expect(useAppStore.getState().agentPanelOpen).toBe(true);
  });

  it('toggles fullscreen workbench via the trailing action button next to Workbench in labelled mode', async () => {
    useAppStore.setState({
      agentPanelOpen: false,
      agentExpanded: false,
    } as never);
    render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );
    const expandBtn = screen.getByRole('button', { name: 'Expand Workbench' });
    await userEvent.click(expandBtn);
    expect(useAppStore.getState().agentPanelOpen).toBe(true);
    expect(useAppStore.getState().agentExpanded).toBe(true);

    const collapseBtn = screen.getByRole('button', { name: 'Collapse Workbench' });
    await userEvent.click(collapseBtn);
    expect(useAppStore.getState().agentPanelOpen).toBe(true);
    expect(useAppStore.getState().agentExpanded).toBe(false);
  });

  it('automatically enters fullscreen workbench when double-clicking the Workbench button', async () => {
    useAppStore.setState({
      agentPanelOpen: true,
      agentExpanded: false,
    } as never);
    render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );
    const workbenchBtn = screen.getByRole('button', { name: 'Workbench' });
    await userEvent.dblClick(workbenchBtn);
    expect(useAppStore.getState().agentPanelOpen).toBe(true);
    expect(useAppStore.getState().agentExpanded).toBe(true);
  });

  it('sets data-suppress-reveal when collapsing navigation and clears it on mouseLeave', async () => {
    const onToggleNavigation = vi.fn();
    const { rerender } = render(
      <ClosureFluentProvider>
        <SideNav labelled onToggleNavigation={onToggleNavigation} />
      </ClosureFluentProvider>,
    );
    const collapseBtn = screen.getByRole('button', { name: 'Collapse navigation' });
    await userEvent.click(collapseBtn);
    expect(onToggleNavigation).toHaveBeenCalledTimes(1);

    rerender(
      <ClosureFluentProvider>
        <SideNav labelled={false} onToggleNavigation={onToggleNavigation} />
      </ClosureFluentProvider>,
    );
    const nav = screen.getByRole('navigation');
    expect(nav).toHaveAttribute('data-suppress-reveal', 'true');

    const expandBtn = screen.getByRole('button', { name: 'Expand navigation' });
    fireEvent.mouseLeave(expandBtn);
    expect(nav).not.toHaveAttribute('data-suppress-reveal');
  });
});
