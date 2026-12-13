/**
 * W2（09-29 ui-fluent-acg-refresh）框架层 + 侧栏 / 底部面板外壳回归。
 *
 * 只锁「外壳契约」——视觉本身（材质透出、指示条滑动、开合动效）归主会话真机验收：
 * - ResizeHandle：拖动期间 data-dragging 点亮强调色细线，抬起 / 取消（中断手势）必须熄灭；
 *   键盘步进不变。
 * - BottomPanel：统一 PanelShell（具名区域）+ WAI-ARIA tablist/tab aria-selected + 横向 NavIndicator；
 *   原有可访问名（Bottom Panel Tabs / Collapse panel）不变。
 * - SideNav：页面项选中指示条挂在 icon-rail-top 里，只跟随 aria-current="page"。
 * - WorkspaceLayout：主区是内容层（closure-layer）；窄窗浮层侧栏是亚克力；侧栏面板装在
 *   入场容器里。
 * - ProjectTree：首次读目录期间显示统一骨架屏（此前整块空白），刷新钮禁用。
 * - TimelinePanel：未初始化态走统一 EmptyState（主操作按钮可达）。
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gitMocks = vi.hoisted(() => ({
  gitIsRepo: vi.fn(async () => false),
  gitInit: vi.fn(async () => ({ initialized: true })),
  gitLog: vi.fn(async () => []),
  gitListBranches: vi.fn(async () => ['main']),
  gitCurrentBranch: vi.fn(async () => 'main'),
  gitCommitDiff: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => ({ oid: 'x' })),
  gitCheckoutBranch: vi.fn(async () => {}),
  gitCreateBranch: vi.fn(async () => {}),
  gitStatusCount: vi.fn(async () => 0),
  gitRestoreVersion: vi.fn(async () => ({ oid: 'y' })),
  gitFileAtCommit: vi.fn(async () => null),
}));
vi.mock('../src/shared/api/git', () => gitMocks);

import { ResizeHandle } from '../src/shared/components/ResizeHandle';
import { BottomPanel } from '../src/features/bottom-panel/BottomPanel';
import { SideNav } from '../src/features/side-nav/SideNav';
import { ProjectTree } from '../src/features/project-tree/ProjectTree';
import { TimelinePanel } from '../src/features/timeline/TimelinePanel';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { useAppStore } from '../src/shared/store/appStore';

const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
const pointerApi = ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const;
const savedPointerApi = Object.fromEntries(pointerApi.map((name) => [name, proto[name]]));

beforeEach(() => {
  proto.setPointerCapture = () => {};
  proto.releasePointerCapture = () => {};
  proto.hasPointerCapture = () => true;
  useAppStore.setState({ resolvedLocale: 'en-US' } as never);
});

afterEach(() => {
  cleanup();
  for (const name of pointerApi) proto[name] = savedPointerApi[name];
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
});

describe('ResizeHandle', () => {
  it('lights the accent line only while dragging; release and cancel both clear it', () => {
    const onResize = vi.fn();
    render(<ResizeHandle onResize={onResize} aria-label="Resize sidebar" />);
    const handle = screen.getByRole('separator', { name: 'Resize sidebar' });
    expect(handle.className).toContain('closure-resize-handle');
    expect(handle.dataset.dragging).toBeUndefined();

    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 100 });
    expect(handle.dataset.dragging).toBe('true');
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(handle.dataset.dragging).toBeUndefined();

    // 中断序列（窗外抬手 / 系统手势）：pointercancel 同样收尾，态不得悬空。
    fireEvent.pointerDown(handle, { pointerId: 2, clientX: 100 });
    expect(handle.dataset.dragging).toBe('true');
    fireEvent.pointerCancel(handle, { pointerId: 2 });
    expect(handle.dataset.dragging).toBeUndefined();
  });

  it('keeps keyboard stepping (arrow = step, shift+arrow = large step)', () => {
    const onResize = vi.fn();
    render(<ResizeHandle onResize={onResize} step={4} largeStep={16} />);
    const handle = screen.getByRole('separator');
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(onResize.mock.calls).toEqual([[4], [-16]]);
  });
});

describe('BottomPanel shell', () => {
  it('is a named PanelShell region with selected tabs and a sliding tab indicator', () => {
    useAppStore.setState({ activeBottomTab: 'output', bottomPanelOpen: true } as never);
    render(<BottomPanel />);

    const region = screen.getByRole('region', { name: 'Bottom panel' });
    expect(region).toHaveClass('closure-panel', 'bottom-panel');
    const tabs = screen.getByRole('tablist', { name: 'Bottom Panel Tabs' });
    expect(within(tabs).getByRole('tab', { name: 'Output' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(tabs).getByRole('tab', { name: 'Tasks' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(tabs.querySelector('[data-nav-indicator="horizontal"]')).not.toBeNull();

    fireEvent.click(within(tabs).getByRole('tab', { name: 'Tasks' }));
    expect(useAppStore.getState().activeBottomTab).toBe('tasks');

    fireEvent.click(screen.getByRole('button', { name: 'Collapse panel' }));
    expect(useAppStore.getState().bottomPanelOpen).toBe(false);
  });
});

describe('SideNav selection indicator', () => {
  it('renders one vertical indicator inside the scrollable rail, tracking the current page item', () => {
    useAppStore.setState({
      activePage: 'outline',
      mainView: 'page',
      projectTreeOpen: false,
    } as never);
    const { container } = render(<SideNav />);
    const top = container.querySelector('.icon-rail-top')!;
    const indicators = top.querySelectorAll(':scope > [data-nav-indicator="vertical"]');
    expect(indicators).toHaveLength(1);
    expect(indicators[0]).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('button', { name: 'Outline' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('WorkspaceLayout frame layers', () => {
  function setViewport(width: number) {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
  }

  beforeEach(() => {
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    };
    useAppStore.setState({
      activePage: 'overview',
      currentProject: null,
      agentPanelOpen: true,
      agentPanelWidth: 360,
      agentExpanded: false,
      projectTreeOpen: true,
      projectTreeWidth: 280,
      activeSidebarPanel: 'explorer',
      mainView: 'page',
      openFiles: [],
      activeFilePath: null,
      splitDirection: 'none',
      splitFilePath: null,
      bottomPanelOpen: false,
    } as never);
  });

  afterEach(() => {
    setViewport(1024);
    useAppStore.setState({
      activePage: 'overview',
      currentProject: null,
      projectTreeWidth: 280,
    } as never);
  });

  it('main area is the content layer; the docked sidebar hosts panels in the entrance container', () => {
    setViewport(1600);
    render(<WorkspaceLayout />);
    expect(document.getElementById('main-content')).toHaveClass('workspace-main', 'closure-layer');
    const sidebar = document.querySelector('.workspace-sidebar')!;
    expect(sidebar).not.toHaveClass('workspace-sidebar--overlay');
    expect(sidebar).not.toHaveClass('closure-acrylic');
    expect(sidebar.querySelector(':scope > .resize-handle')).not.toBeNull();
  });

  it('narrow-window overlay sidebar floats on acrylic', async () => {
    setViewport(1024);
    useAppStore.setState({
      projectTreeWidth: 400,
      currentProject: { projectId: 'a', name: 'A', path: '/a', type: 'novel' },
    } as never);
    render(<WorkspaceLayout />);
    fireEvent.click(await screen.findByRole('button', { name: 'Explorer' }));
    const overlay = document.querySelector('.workspace-sidebar--overlay');
    expect(overlay).toHaveClass('closure-acrylic');
  });
});

describe('ProjectTree loading state', () => {
  it('shows the shared skeleton (busy status) while the first directory read is pending', async () => {
    let resolveRead!: (entries: unknown[]) => void;
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        readDirectory: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveRead = resolve;
            }),
        ),
      },
    };
    useAppStore.setState({
      currentProject: { projectId: 'p', name: 'Novel', path: '/novel', type: 'novel' },
      openFiles: [],
      activeFilePath: null,
      mainView: 'files',
    } as never);
    render(<ProjectTree />);

    expect(screen.getByRole('status', { name: 'Loading' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: /refresh/i })).toBeDisabled();
    expect(screen.queryByRole('tree')).toBeNull();

    await act(async () => {
      resolveRead([{ name: 'a.md', path: '/a.md', isDir: false }]);
    });
    expect(await screen.findByRole('tree')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
  });
});

describe('TimelinePanel shell states', () => {
  it('uninitialised project renders the shared empty state with the enable action', async () => {
    gitMocks.gitIsRepo.mockResolvedValue(false);
    useAppStore.setState({
      currentProject: { projectId: 'p', name: 'P', path: '/proj', type: 'novel' },
      agentRunStates: {},
    } as never);
    render(<TimelinePanel />);
    const empty = await screen.findByRole('group', {
      name: 'Enable the timeline for this project',
    });
    expect(empty).toHaveClass('closure-empty-state');
    fireEvent.click(within(empty).getByRole('button', { name: 'Enable version management' }));
    expect(gitMocks.gitInit).toHaveBeenCalledWith('/proj');
  });
});
