/**
 * 停靠侧栏开合动效（09-29 ui-fluent-acg-refresh W2 补做）：相位判定纯函数 + 布局集成。
 *
 * Run: `cd apps/desktop/client/ui && npx vitest run test/sidebarMotion.test.tsx`
 * (never repo-root npx vitest — jsdom env lost — testing-discipline)
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import {
  nextSidebarMotion,
  SIDEBAR_MOTION_MS,
  type SidebarMotionState,
} from '../src/widgets/layout/useSidebarMotion';
import { useAppStore } from '../src/shared/store/appStore';

describe('nextSidebarMotion', () => {
  const idle = (docked: boolean, open: boolean): SidebarMotionState => ({
    docked,
    open,
    phase: 'idle',
  });

  it('停靠态下开 / 关侧栏 → opening / closing', () => {
    expect(nextSidebarMotion(idle(false, false), true, true, false).phase).toBe('opening');
    expect(nextSidebarMotion(idle(true, true), false, false, false).phase).toBe('closing');
  });

  it('窗口跨断点导致的停靠 ↔ 浮层翻转（侧栏开关不变）不做动画', () => {
    expect(nextSidebarMotion(idle(true, true), false, true, false).phase).toBe('idle');
    expect(nextSidebarMotion(idle(false, true), true, true, false).phase).toBe('idle');
  });

  it('浮层态下开 / 关（不停靠）不做动画', () => {
    expect(nextSidebarMotion(idle(false, false), false, true, false).phase).toBe('idle');
    expect(nextSidebarMotion(idle(false, true), false, false, false).phase).toBe('idle');
  });

  it('减少动态效果 → 即时（idle）', () => {
    expect(nextSidebarMotion(idle(true, true), false, false, true).phase).toBe('idle');
    expect(nextSidebarMotion(idle(false, false), true, true, true).phase).toBe('idle');
  });

  it('输入不变时返回同一对象（不触发重渲染）', () => {
    const prev: SidebarMotionState = { docked: true, open: true, phase: 'opening' };
    expect(nextSidebarMotion(prev, true, true, false)).toBe(prev);
  });

  it('关闭中途重开 → opening', () => {
    const closing: SidebarMotionState = { docked: false, open: false, phase: 'closing' };
    expect(nextSidebarMotion(closing, true, true, false).phase).toBe('opening');
  });
});

describe('WorkspaceLayout 停靠侧栏开合', () => {
  function setViewport(width: number) {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
  }
  const body = () => document.querySelector('.workspace-body') as HTMLElement;
  const sidebar = () => document.querySelector('.workspace-sidebar');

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
    setViewport(1600);
  });

  afterEach(() => {
    vi.useRealTimers();
    delete document.documentElement.dataset.motion;
    cleanup();
    setViewport(1024);
  });

  it('网格固定 3 列：侧栏关闭时侧栏列为 0，而不是少一列', () => {
    render(<WorkspaceLayout />);
    expect(body().style.gridTemplateColumns).toMatch(/^\d+px 284px minmax\(0(?:px)?, 1fr\)$/);
    act(() => {
      useAppStore.setState({ projectTreeOpen: false } as never);
    });
    expect(body().style.gridTemplateColumns).toMatch(/^\d+px 0px minmax\(0(?:px)?, 1fr\)$/);
  });

  it('静止态不挂过渡类；停靠侧栏宽度交给网格列，面板内容宽度经 --sidebar-content-width', () => {
    render(<WorkspaceLayout />);
    expect(body()).not.toHaveClass('workspace-body--sidebar-motion');
    const el = sidebar() as HTMLElement;
    expect(el).toHaveClass('workspace-sidebar--docked');
    expect(el.style.width).toBe('');
    expect(el.style.getPropertyValue('--sidebar-content-width')).toBe('280px');
  });

  it('关闭：收起动画期间保留挂载（inert），到点后卸载', () => {
    vi.useFakeTimers();
    render(<WorkspaceLayout />);
    act(() => {
      useAppStore.setState({ projectTreeOpen: false } as never);
    });

    const closing = sidebar() as HTMLElement;
    expect(closing).toHaveClass('workspace-sidebar--docked', 'workspace-sidebar--closing');
    expect(closing).toHaveAttribute('aria-hidden', 'true');
    expect(closing.hasAttribute('inert')).toBe(true);
    expect(closing.querySelector(':scope > .resize-handle')).toBeNull();
    expect(body()).toHaveClass('workspace-body--sidebar-motion');

    act(() => {
      vi.advanceTimersByTime(SIDEBAR_MOTION_MS);
    });
    expect(sidebar()).toBeNull();
    expect(body()).not.toHaveClass('workspace-body--sidebar-motion');
  });

  it('打开：挂 opening 与过渡类，到点后回静止态', () => {
    vi.useFakeTimers();
    useAppStore.setState({ projectTreeOpen: false } as never);
    render(<WorkspaceLayout />);
    expect(sidebar()).toBeNull();

    act(() => {
      useAppStore.setState({ projectTreeOpen: true } as never);
    });
    expect(sidebar()).toHaveClass('workspace-sidebar--docked', 'workspace-sidebar--opening');
    expect(body()).toHaveClass('workspace-body--sidebar-motion');

    act(() => {
      vi.advanceTimersByTime(SIDEBAR_MOTION_MS);
    });
    expect(sidebar()).not.toHaveClass('workspace-sidebar--opening');
    expect(body()).not.toHaveClass('workspace-body--sidebar-motion');
  });

  it('减少动态效果：关闭即时卸载，不挂过渡类', () => {
    document.documentElement.dataset.motion = 'reduced';
    render(<WorkspaceLayout />);
    act(() => {
      useAppStore.setState({ projectTreeOpen: false } as never);
    });
    expect(sidebar()).toBeNull();
    expect(body()).not.toHaveClass('workspace-body--sidebar-motion');
  });

  it('拖拽调宽不触发开合过渡', () => {
    render(<WorkspaceLayout />);
    act(() => {
      useAppStore.setState({ projectTreeWidth: 320 } as never);
    });
    expect(body()).not.toHaveClass('workspace-body--sidebar-motion');
    expect(body().style.gridTemplateColumns).toContain('324px');
  });

  it('左侧导航栏展开 / 收起切换时挂载网格与导航过渡类，到点后回静止态', () => {
    vi.useFakeTimers();
    useAppStore.setState({ navigationExpanded: true } as never);
    render(<WorkspaceLayout />);
    const nav = () => document.querySelector('.icon-rail') as HTMLElement;
    expect(nav()).not.toHaveClass('icon-rail--motion');

    act(() => {
      useAppStore.setState({ navigationExpanded: false } as never);
    });
    expect(body()).toHaveClass('workspace-body--sidebar-motion');
    expect(nav()).toHaveClass('icon-rail--motion');

    act(() => {
      vi.advanceTimersByTime(SIDEBAR_MOTION_MS);
    });
    expect(body()).not.toHaveClass('workspace-body--sidebar-motion');
    expect(nav()).not.toHaveClass('icon-rail--motion');
  });

  it('工作台停靠态：关闭时经历 closing → collapsed，重新打开时挂载 opening', () => {
    vi.useFakeTimers();
    render(<WorkspaceLayout />);
    const pane = () => document.querySelector('.workspace-agent-pane') as HTMLElement;
    expect(pane()).not.toHaveClass('workspace-agent-pane--collapsed');

    act(() => {
      useAppStore.setState({ agentPanelOpen: false } as never);
    });
    expect(pane()).toHaveClass('workspace-agent-pane--closing');
    expect(pane()).not.toHaveClass('workspace-agent-pane--collapsed');

    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(pane()).toHaveClass('workspace-agent-pane--collapsed');
    expect(pane()).not.toHaveClass('workspace-agent-pane--temporarily-hidden');

    act(() => {
      useAppStore.setState({ agentPanelOpen: true } as never);
    });
    expect(pane()).toHaveClass('workspace-agent-pane--opening');
    expect(pane()).not.toHaveClass('workspace-agent-pane--collapsed');

    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(pane()).not.toHaveClass('workspace-agent-pane--opening');
  });

  it('工作台进入与退出全屏时分别挂载 expanding 与 unexpanding 过渡类', () => {
    vi.useFakeTimers();
    render(<WorkspaceLayout />);
    const pane = () => document.querySelector('.workspace-agent-pane') as HTMLElement;
    const main = () => document.querySelector('#main-content') as HTMLElement;

    act(() => {
      useAppStore.setState({ agentExpanded: true } as never);
    });
    expect(pane()).toHaveClass('workspace-agent-pane--expanding');

    act(() => {
      vi.advanceTimersByTime(SIDEBAR_MOTION_MS);
    });
    expect(pane()).not.toHaveClass('workspace-agent-pane--expanding');

    act(() => {
      useAppStore.setState({ agentExpanded: false } as never);
    });
    expect(main()).toHaveClass('workspace-main--unexpanding');

    act(() => {
      vi.advanceTimersByTime(SIDEBAR_MOTION_MS);
    });
    expect(main()).not.toHaveClass('workspace-main--unexpanding');
  });

  it('animationend 立即收尾并忽略子元素冒泡与无关动画名', () => {
    vi.useFakeTimers();
    render(<WorkspaceLayout />);
    act(() => {
      useAppStore.setState({ projectTreeOpen: false } as never);
    });

    const closing = sidebar() as HTMLElement;
    expect(closing).toHaveClass('workspace-sidebar--closing');

    // 子元素冒泡的 animationend 不应提前收尾
    const child = closing.firstElementChild as HTMLElement;
    expect(child).not.toBeNull();
    act(() => {
      const childEv = Object.assign(new Event('animationend', { bubbles: true }), {
        animationName: 'closure-workspace-sidebar-close',
      });
      child.dispatchEvent(childEv);
    });
    expect(sidebar()).toHaveClass('workspace-sidebar--closing');

    // 宿主上无关动画名不应提前收尾
    act(() => {
      const wrongEv = Object.assign(new Event('animationend'), {
        animationName: 'closure-fade-rise',
      });
      closing.dispatchEvent(wrongEv);
    });
    expect(sidebar()).toHaveClass('workspace-sidebar--closing');

    // 宿主匹配前缀的 animationend 立即卸载，无需等待 SIDEBAR_MOTION_MS
    act(() => {
      const matchEv = Object.assign(new Event('animationend'), {
        animationName: 'closure-workspace-sidebar-close',
      });
      closing.dispatchEvent(matchEv);
    });
    expect(sidebar()).toBeNull();
    expect(body()).not.toHaveClass('workspace-body--sidebar-motion');
  });

  it('连续 3 次快切撤销旧兜底计时器与旧监听器，仅按末次切换收尾', () => {
    vi.useFakeTimers();
    render(<WorkspaceLayout />);

    // 第 1 次：关（启动 t=0 的 300ms 兜底）
    act(() => {
      useAppStore.setState({ projectTreeOpen: false } as never);
    });
    expect(sidebar()).toHaveClass('workspace-sidebar--closing');

    act(() => {
      vi.advanceTimersByTime(150);
    });
    // 第 2 次：重开（撤销第 1 次计时器，启动 t=150 的 300ms 兜底）
    act(() => {
      useAppStore.setState({ projectTreeOpen: true } as never);
    });
    expect(sidebar()).toHaveClass('workspace-sidebar--opening');

    act(() => {
      vi.advanceTimersByTime(150);
    });
    // t=300：若第 1 次计时器未被撤销，这里会误收尾；紧接着发起第 3 次：再关（启动 t=300 的 300ms 兜底）
    expect(sidebar()).toHaveClass('workspace-sidebar--opening');
    act(() => {
      useAppStore.setState({ projectTreeOpen: false } as never);
    });
    expect(sidebar()).toHaveClass('workspace-sidebar--closing');

    // t=450：第 2 次计时器原定到期点，必须已被撤销，侧栏仍在 closing 中
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(sidebar()).toHaveClass('workspace-sidebar--closing');

    // 经匹配 animationend 立即完成末次 closing
    act(() => {
      const matchEv = Object.assign(new Event('animationend'), {
        animationName: 'closure-workspace-sidebar-close',
      });
      (sidebar() as HTMLElement).dispatchEvent(matchEv);
    });
    expect(sidebar()).toBeNull();
    expect(body()).not.toHaveClass('workspace-body--sidebar-motion');
  });

  it('停靠侧栏退场规则重置 grid-column: auto，避免与 --docked 的 grid-column: 2 叠加造成双倍右偏', () => {
    const workspaceCss = readFileSync(
      resolve(__dirname, '../src/shared/styles/layout/workspace.css'),
      'utf8',
    );
    const closingMatch = workspaceCss.match(
      /\.workspace-body--sidebar-motion \.workspace-sidebar--closing\s*\{([^}]*)\}/,
    );
    expect(closingMatch?.[1]).toBeTruthy();
    expect(closingMatch![1]).toMatch(/\bposition:\s*absolute;/);
    expect(closingMatch![1]).toMatch(/\bgrid-column:\s*auto;/);
    expect(closingMatch![1]).toMatch(/\bleft:\s*var\(--workspace-nav-width,\s*48px\);/);
  });
});
