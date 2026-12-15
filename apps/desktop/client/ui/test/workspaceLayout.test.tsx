import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { useAppStore } from '../src/shared/store/appStore';

describe('WorkspaceLayout', () => {
  // Pre-warm lazy route/panel chunks so cold Vite transforms under Windows parallel worker
  // load cannot starve findByRole's async window while still exercising WorkspaceLayout's
  // React.lazy + Suspense boundaries.
  beforeAll(async () => {
    await Promise.all([
      import('../src/features/overview/OverviewPage'),
      import('../src/features/bottom-panel/BottomPanel'),
    ]);
  });

  beforeEach(() => {
    useAppStore.setState({
      activePage: 'overview',
      currentProject: null,
      bottomPanelOpen: false,
      activeBottomTab: 'output',
      agentPanelOpen: false,
      agentExpanded: false,
      mainView: 'page',
      openFiles: [],
      resolvedLocale: 'en-US',
    });
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({
      activePage: 'overview',
      currentProject: null,
      bottomPanelOpen: false,
      activeBottomTab: 'output',
      agentPanelOpen: false,
      agentExpanded: false,
      mainView: 'page',
      openFiles: [],
    });
    delete (window as any).closureDesktop;
  });

  it('renders the standalone overview page by default', async () => {
    render(<WorkspaceLayout />);

    expect(screen.getByRole('navigation', { name: 'Workspace navigation' })).toBeInTheDocument();
    // OverviewPage is lazy-loaded; its project-name input renders the translated placeholder.
    expect(
      await screen.findByPlaceholderText('Project Name', {}, { timeout: 15_000 }),
    ).toBeInTheDocument();
  });

  it('renders editor workspace and bottom panel for non-standalone modules', async () => {
    useAppStore.setState({ activePage: 'novel', bottomPanelOpen: true, agentPanelOpen: true });

    render(<WorkspaceLayout />);

    expect(screen.getByRole('navigation', { name: 'Workspace navigation' })).toBeInTheDocument();
    expect(
      await screen.findByRole('tablist', { name: 'Bottom Panel Tabs' }, { timeout: 15_000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Collapse panel' })).toBeInTheDocument();
    // At this JSDOM width the workbench is temporarily hidden, but remains mounted.
    expect(document.querySelector('.workspace-agent-pane')).toBeInTheDocument();
  });

  // dogfood R2 #19：watch 生命周期从 ProjectTree 移到布局级——项目打开期间恰好一个
  // watcher，不随侧栏面板/文件树开合（即 ProjectTree 挂卸）重启。
  it('项目打开期间启动目录 watcher，卸载（项目关闭）时停止', async () => {
    const watchProject = vi.fn(async () => {});
    const unwatchProject = vi.fn(async () => {});
    (window as any).closureDesktop = { project: { watchProject, unwatchProject } };
    useAppStore.setState({
      currentProject: { projectId: 'a', name: 'Project A', path: '/project-a', type: 'novel' },
    } as any);

    const view = render(<WorkspaceLayout />);

    await waitFor(() => {
      expect(watchProject).toHaveBeenCalledTimes(1);
      expect(watchProject).toHaveBeenCalledWith('/project-a');
    });
    expect(unwatchProject).not.toHaveBeenCalled();

    view.unmount();

    await waitFor(() => expect(unwatchProject).toHaveBeenCalledTimes(1));
  });

  it('切换项目时 watcher 换向：先停旧再启新', async () => {
    const watchProject = vi.fn(async () => {});
    const unwatchProject = vi.fn(async () => {});
    (window as any).closureDesktop = { project: { watchProject, unwatchProject } };
    useAppStore.setState({
      currentProject: { projectId: 'a', name: 'Project A', path: '/project-a', type: 'novel' },
    } as any);

    render(<WorkspaceLayout />);
    await waitFor(() => expect(watchProject).toHaveBeenCalledWith('/project-a'));

    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'b', name: 'Project B', path: '/project-b', type: 'novel' },
      } as any);
    });

    await waitFor(() => {
      expect(unwatchProject).toHaveBeenCalledTimes(1);
      expect(watchProject).toHaveBeenCalledTimes(2);
      expect(watchProject).toHaveBeenLastCalledWith('/project-b');
    });
  });
});

// ── CR-09-27-fluent2-shell-15/16/24 布局临时态行为 ──
// jsdom 无布局：WorkspaceLayout 的 measure 在 getBoundingClientRect 为 0 时
// 回退 window.innerWidth，故以 innerWidth 覆写 + resize 事件驱动测宽（模式同
// structureChromeSticky.test.tsx）。遮蔽断言走 React 状态机输出的类名
// （--temporarily-hidden 由 state 直接驱动，是行为契约本身；真实级联/几何
// 归主会话真机视觉验收）。
describe('WorkspaceLayout transient layout state', () => {
  function setViewport(width: number) {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
  }

  beforeEach(() => {
    (window as any).closureDesktop = {
      project: { watchProject: vi.fn(async () => {}), unwatchProject: vi.fn(async () => {}) },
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
    } as any);
  });

  afterEach(() => {
    cleanup();
    setViewport(1024); // jsdom 默认宽，防泄漏进其他测试
    useAppStore.setState({
      activePage: 'overview',
      currentProject: null,
      agentPanelOpen: true,
      agentExpanded: false,
      mainView: 'page',
      openFiles: [],
      activeFilePath: null,
    } as any);
    delete (window as any).closureDesktop;
  });

  it('临时工作台态在跨断点往返后不复活（CR-09-27-fluent2-shell-15）', () => {
    setViewport(1024); // 单主面带宽（900–1179）
    render(<WorkspaceLayout />);

    // 进入临时工作台：主区被遮蔽、工作台可见
    fireEvent.click(screen.getByRole('button', { name: 'Open workbench' }));
    expect(document.querySelector('.workspace-main--temporarily-hidden')).toBeInTheDocument();

    // 放宽到多面板模式（临时态语义外）再收回单主面：临时态不得凭空复活
    setViewport(1300);
    expect(document.querySelector('.workspace-main--temporarily-hidden')).not.toBeInTheDocument();
    setViewport(1024);
    expect(document.querySelector('.workspace-main--temporarily-hidden')).not.toBeInTheDocument();
    expect(document.querySelector('.workspace-agent-pane--temporarily-hidden')).toBeInTheDocument();
  });

  it('单主面下打开文件退出临时遮蔽露出主区（CR-09-27-fluent2-shell-24）', () => {
    setViewport(1024);
    render(<WorkspaceLayout />);

    fireEvent.click(screen.getByRole('button', { name: 'Open workbench' }));
    expect(document.querySelector('.workspace-main--temporarily-hidden')).toBeInTheDocument();

    // 打开文件（openFile 语义：mainView→files + openFiles/activeFilePath 落地）
    act(() => {
      useAppStore.setState({
        mainView: 'files',
        openFiles: [
          {
            id: 't1',
            path: '/p/chapter-01.md',
            name: 'chapter-01.md',
            content: '',
            savedContent: '',
          },
        ],
        activeFilePath: '/p/chapter-01.md',
      } as any);
    });

    expect(document.querySelector('.workspace-main--temporarily-hidden')).not.toBeInTheDocument();
    expect(document.querySelector('.workspace-agent-pane--temporarily-hidden')).toBeInTheDocument();
  });

  it('项目切换后侧栏浮层复位（CR-09-27-fluent2-shell-16）', async () => {
    setViewport(1024);
    // 单主面下工作台不占停靠宽度（requiredAgent=0），加宽文件树让宽度不足以
    // 停靠（1024−48−400−4=572 < 620）→ 侧栏面板点击走浮层路径。
    useAppStore.setState({ projectTreeWidth: 400 } as any);
    useAppStore.setState({
      currentProject: { projectId: 'a', name: 'A', path: '/project-a', type: 'novel' },
    } as any);
    render(<WorkspaceLayout />);

    // 侧栏面板点击在非停靠模式下打开浮层
    fireEvent.click(await screen.findByRole('button', { name: 'Explorer' }));
    expect(document.querySelector('.workspace-sidebar--overlay')).toBeInTheDocument();

    // 切换项目：浮层是一次性导航态，不跨项目继承
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'b', name: 'B', path: '/project-b', type: 'novel' },
      } as any);
    });
    await screen.findByRole('button', { name: 'Explorer' });
    expect(document.querySelector('.workspace-sidebar--overlay')).not.toBeInTheDocument();
    expect(document.querySelector('.workspace-sidebar')).toBeInTheDocument();
  });

  it('关树→重开树不复活侧栏浮层（CR-09-27-fluent2-shell-16 终检补齐）', async () => {
    setViewport(1024);
    useAppStore.setState({ projectTreeWidth: 400 } as any);
    useAppStore.setState({
      currentProject: { projectId: 'a', name: 'A', path: '/project-a', type: 'novel' },
    } as any);
    render(<WorkspaceLayout />);

    // 非停靠模式下打开浮层侧栏
    fireEvent.click(await screen.findByRole('button', { name: 'Explorer' }));
    expect(document.querySelector('.workspace-sidebar--overlay')).toBeInTheDocument();

    // 关闭项目树：本轮浏览结束，浮层态一并清除
    act(() => {
      useAppStore.setState({ projectTreeOpen: false } as any);
    });
    // 重开树：新浏览会话，浮层不复活
    act(() => {
      useAppStore.setState({ projectTreeOpen: true } as any);
    });
    expect(document.querySelector('.workspace-sidebar--overlay')).not.toBeInTheDocument();
  });
});
