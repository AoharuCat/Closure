import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchExecutionQuestion as ExecutionQuestion } from '@closure/shared-contracts';

const apiMocks = vi.hoisted(() => ({
  resolveAgentQuestion: vi.fn(async () => ({})),
}));
vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/agent')>();
  return {
    ...actual,
    resolveAgentQuestion: (...args: unknown[]) => apiMocks.resolveAgentQuestion(...(args as [any])),
  };
});

import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { deriveWorkspaceLayout } from '../src/widgets/layout/workspaceLayoutModel';
import { WorkbenchExecutionQuestion } from '../src/features/agent-panel/WorkbenchExecutionQuestion';
import { CandidateQuestionCard } from '../src/features/agent-panel/CandidateQuestionCard';
import {
  cleanCandidateHeadlineForAuthor,
  formatReadScopeDetailForAuthor,
  isTechnicalSlug,
  sanitizeCandidateAxisTag,
  sanitizeCandidateDetailForAuthor,
} from '../src/features/agent-panel/questionDisplayFormat';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import type { PendingQuestionView } from '../src/shared/store/agentDiffSlice';

const UI_ROOT = resolve(__dirname, '..');

function readCss(relPath: string): string {
  return readFileSync(resolve(UI_ROOT, relPath), 'utf8');
}

function setViewport(width: number): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
}

describe('U3 P2-A: 写作页与全工作区左侧二级侧栏防遮挡布局与层级', () => {
  beforeEach(() => {
    (window as any).closureDesktop = {
      project: { watchProject: vi.fn(async () => {}), unwatchProject: vi.fn(async () => {}) },
    };
    useModalStackStore.setState({ entries: [] });
    useAppStore.setState({
      resolvedLocale: 'en-US',
      activePage: 'writing',
      currentProject: { projectId: 'p1', name: 'Teio', path: '/teio', type: 'novel' },
      agentPanelOpen: true,
      agentPanelWidth: 360,
      agentExpanded: false,
      navigationExpanded: true,
      projectTreeOpen: false,
      projectTreeWidth: 220,
      activeSidebarPanel: 'explorer',
      mainView: 'page',
      openFiles: [],
      activeFilePath: null,
      splitDirection: 'none',
      splitFilePath: null,
      bottomPanelOpen: false,
    } as any);
  });

  afterEach(() => {
    cleanup();
    setViewport(1024);
    useModalStackStore.setState({ entries: [] });
    useAppStore.setState({
      activePage: 'overview',
      currentProject: null,
      projectTreeOpen: false,
      projectTreeWidth: 220,
      navigationExpanded: null,
    } as any);
    delete (window as any).closureDesktop;
  });

  it('deriveWorkspaceLayout 为写作页预留章节列宽度，避免 1440px 挤压主编辑区或被章节列遮挡', () => {
    // 写作页（额外预留 196px 章节列）+ 1440px + 工作台打开 → 走高层级浮层抽屉而非挤压停靠
    const writingWithWorkbench = deriveWorkspaceLayout(1440, true, 220, true, 360, null, true, 196);
    expect(writingWithWorkbench.treeDocked).toBe(false);

    // 写作页 + 1440px + 工作台收起 → 空间充足，正常停靠
    const writingWithoutWorkbench = deriveWorkspaceLayout(
      1440,
      true,
      220,
      false,
      360,
      null,
      true,
      196,
    );
    expect(writingWithoutWorkbench.treeDocked).toBe(true);

    // 非写作页（extraPrimaryFloorPx=0）+ 1440px + 220px 侧栏 + 360px 工作台 → 保持原有停靠行为
    const overviewWithWorkbench = deriveWorkspaceLayout(1440, true, 220, true, 360, null, true, 0);
    expect(overviewWithWorkbench.treeDocked).toBe(true);
  });

  it('写作页 1440px 下打开全部 4 个左侧二级侧栏均以高层级浮层抽屉完整展示，且关闭钮 / 背景点击 / Esc 正常收起', async () => {
    setViewport(1440);
    render(<WorkspaceLayout />);

    const panels: Array<{ label: string; id: string }> = [
      { label: 'Explorer', id: 'explorer' },
      { label: 'Search', id: 'search' },
      { label: 'Version history', id: 'timeline' },
      { label: 'World State', id: 'world' },
    ];

    for (const panel of panels) {
      fireEvent.click(await screen.findByRole('button', { name: panel.label }));
      await waitFor(() => {
        const sidebar = document.querySelector('.workspace-sidebar') as HTMLElement | null;
        expect(sidebar).not.toBeNull();
        expect(sidebar).toHaveClass('workspace-sidebar--overlay', 'closure-acrylic');
        expect(sidebar?.dataset.sidebarMode).toBe('overlay');
        expect(sidebar?.dataset.sidebarPanel).toBe(panel.id);
        expect(sidebar).toHaveAttribute('aria-hidden', 'false');
        expect(document.querySelector('.workspace-sidebar-backdrop')).not.toBeNull();
        expect(document.getElementById('main-content')).not.toHaveClass(
          'workspace-main--temporarily-hidden',
        );
      });
    }

    // 点浮层关闭钮应同步关掉浮层与 projectTreeOpen，不留僵尸状态
    fireEvent.click(screen.getByRole('button', { name: 'Close sidebar' }));
    expect(document.querySelector('.workspace-sidebar--overlay')).toBeNull();
    expect(useAppStore.getState().projectTreeOpen).toBe(false);

    // 再次打开并按 Esc：有更高模态栈时不误关侧栏；无模态时 Esc 正常关闭
    fireEvent.click(await screen.findByRole('button', { name: 'Version history' }));
    expect(document.querySelector('.workspace-sidebar--overlay')).not.toBeNull();

    act(() => {
      useModalStackStore.getState().pushModal({ id: 'test-confirm', priority: 'confirm' });
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.querySelector('.workspace-sidebar--overlay')).not.toBeNull();

    act(() => {
      useModalStackStore.getState().removeModal('test-confirm');
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.querySelector('.workspace-sidebar--overlay')).toBeNull();
    expect(useAppStore.getState().projectTreeOpen).toBe(false);

    // 点外部遮罩背景也可干净关闭
    fireEvent.click(await screen.findByRole('button', { name: 'Search' }));
    const backdrop = document.querySelector('.workspace-sidebar-backdrop') as HTMLElement;
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop);
    expect(document.querySelector('.workspace-sidebar--overlay')).toBeNull();
    expect(useAppStore.getState().projectTreeOpen).toBe(false);
  });

  it('停靠态侧栏因宽度变化或切入写作页转为非停靠时自动升为浮层而不静默隐藏', async () => {
    setViewport(1440);
    useAppStore.setState({
      activePage: 'overview',
      projectTreeOpen: true,
      projectTreeWidth: 220,
      activeSidebarPanel: 'timeline',
    } as any);
    render(<WorkspaceLayout />);
    await screen.findByRole('navigation', { name: 'Workspace navigation' });
    expect(document.querySelector('.workspace-sidebar--docked')).not.toBeNull();

    // 切入写作页（或面板自动扩宽至 340px）导致无法停靠 → 平滑转为可见浮层，不落入 --hidden
    act(() => {
      useAppStore.setState({ activePage: 'writing' } as any);
    });
    await waitFor(() => {
      expect(document.querySelector('.workspace-sidebar--overlay')).not.toBeNull();
      expect(document.querySelector('.workspace-sidebar--hidden')).toBeNull();
    });
  });

  it('非 SideNav 入口（ChainOutcome / TopBar / Ctrl+B / CommandPalette / Atlas）在 1440px 写作页均拉起可见浮层，且保留 CR-16 裸 setState 不复活契约', async () => {
    setViewport(1440);
    render(<WorkspaceLayout />);
    await screen.findByRole('navigation', { name: 'Workspace navigation' });

    // 1) ChainOutcome「世界」按钮 → setActiveSidebarPanel('world')
    act(() => {
      useAppStore.getState().setActiveSidebarPanel('world');
    });
    await waitFor(() => {
      const sidebar = document.querySelector('.workspace-sidebar') as HTMLElement | null;
      expect(sidebar).not.toBeNull();
      expect(sidebar).toHaveClass('workspace-sidebar--overlay');
      expect(sidebar).not.toHaveClass('workspace-sidebar--hidden');
      expect(sidebar?.dataset.sidebarPanel).toBe('world');
      expect(sidebar).toHaveAttribute('aria-hidden', 'false');
    });

    // Ctrl+B / CommandPalette toggle 关闭
    act(() => {
      useAppStore.getState().toggleProjectTree();
    });
    await waitFor(() => {
      expect(document.querySelector('.workspace-sidebar--overlay')).toBeNull();
      expect(useAppStore.getState().projectTreeOpen).toBe(false);
    });

    // 2) Ctrl+B / CommandPalette toggle 打开（从关闭态切开）
    act(() => {
      useAppStore.getState().toggleProjectTree();
    });
    await waitFor(() => {
      const sidebar = document.querySelector('.workspace-sidebar') as HTMLElement | null;
      expect(sidebar).not.toBeNull();
      expect(sidebar).toHaveClass('workspace-sidebar--overlay');
      expect(sidebar).not.toHaveClass('workspace-sidebar--hidden');
    });

    // 3) TopBar 版本历史（setProjectTreeOpen(true) + setActiveSidebarPanel('timeline')）
    act(() => {
      useAppStore.getState().setProjectTreeOpen(false);
    });
    act(() => {
      useAppStore.getState().setProjectTreeOpen(true);
      useAppStore.getState().setActiveSidebarPanel('timeline');
    });
    await waitFor(() => {
      const sidebar = document.querySelector('.workspace-sidebar') as HTMLElement | null;
      expect(sidebar).not.toBeNull();
      expect(sidebar).toHaveClass('workspace-sidebar--overlay');
      expect(sidebar?.dataset.sidebarPanel).toBe('timeline');
    });

    // 4) Atlas 跳转世界面板（navigateFromAtlas worldState）
    act(() => {
      useAppStore.getState().setProjectTreeOpen(false);
    });
    act(() => {
      useAppStore.getState().navigateFromAtlas('/teio', { host: 'worldState' });
    });
    await waitFor(() => {
      const sidebar = document.querySelector('.workspace-sidebar') as HTMLElement | null;
      expect(sidebar).not.toBeNull();
      expect(sidebar).toHaveClass('workspace-sidebar--overlay');
      expect(sidebar?.dataset.sidebarPanel).toBe('world');
    });

    // 5) CR-16 回归锁：关闭后裸 setState({ projectTreeOpen: true })（非显式用户动作 / 持久化恢复）绝不复活浮层
    act(() => {
      useAppStore.setState({ projectTreeOpen: false } as any);
    });
    act(() => {
      useAppStore.setState({ projectTreeOpen: true } as any);
    });
    await waitFor(() => {
      expect(document.querySelector('.workspace-sidebar--overlay')).toBeNull();
      expect(document.querySelector('.workspace-sidebar--hidden')).not.toBeNull();
    });
  });

  it('写作页浮层态切页或展开工作台时同步关闭 projectTreeOpen，避免切到概览页复活停靠侧栏；停靠态切页保持不变', async () => {
    setViewport(1440);
    render(<WorkspaceLayout />);

    // 写作页打开浮层侧栏
    fireEvent.click(await screen.findByRole('button', { name: 'World State' }));
    await waitFor(() => {
      expect(document.querySelector('.workspace-sidebar--overlay')).not.toBeNull();
      expect(useAppStore.getState().projectTreeOpen).toBe(true);
    });

    // 直接点左导航切到 Overview → 同步关闭浮层与 projectTreeOpen，不在概览页以停靠态复活
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await waitFor(() => {
      expect(useAppStore.getState().activePage).toBe('overview');
      expect(useAppStore.getState().projectTreeOpen).toBe(false);
      expect(document.querySelector('.workspace-sidebar--docked')).toBeNull();
      expect(document.querySelector('.workspace-sidebar--overlay')).toBeNull();
    });

    // 概览页正常以停靠态打开侧栏，再切到 Outline → 停靠态保持打开不被误关
    fireEvent.click(screen.getByRole('button', { name: 'Explorer' }));
    await waitFor(() => {
      expect(document.querySelector('.workspace-sidebar--docked')).not.toBeNull();
      expect(useAppStore.getState().projectTreeOpen).toBe(true);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Outline' }));
    await waitFor(() => {
      expect(useAppStore.getState().activePage).toBe('outline');
      expect(useAppStore.getState().projectTreeOpen).toBe(true);
      expect(document.querySelector('.workspace-sidebar--docked')).not.toBeNull();
    });

    // 回到写作页（已停靠侧栏平滑升浮层）后展开全屏工作台 → 同步关掉浮层与 projectTreeOpen
    const nav = screen.getByRole('navigation', { name: 'Workspace navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Writing' }));
    await waitFor(() => {
      expect(document.querySelector('.workspace-sidebar--overlay')).not.toBeNull();
    });
    fireEvent.click(within(nav).getByRole('button', { name: 'Expand Workbench' }));
    await waitFor(() => {
      expect(useAppStore.getState().agentExpanded).toBe(true);
      expect(useAppStore.getState().projectTreeOpen).toBe(false);
      expect(document.querySelector('.workspace-sidebar--overlay')).toBeNull();
    });
  });

  it('CSS 层级契约：.workspace-row 不建隔离层叠上下文（避免压盖非 Portal fixed 浮层），侧栏浮层与左导航高于任何页内列/抽屉', () => {
    const workspaceCss = readCss('src/shared/styles/layout/workspace.css');
    const sidebarCss = readCss('src/shared/styles/layout/sidebar.css');

    const workspaceRowBlock = workspaceCss.match(/\.workspace-row\s*\{[^}]*\}/s)?.[0] ?? '';
    expect(workspaceRowBlock).not.toBe('');
    expect(workspaceRowBlock).not.toMatch(/z-index\s*:/);
    expect(workspaceRowBlock).not.toMatch(/isolation\s*:\s*isolate/);
    expect(workspaceCss).toMatch(
      /\.workspace-sidebar--docked\s*\{[^}]*z-index:\s*calc\(var\(--z-base\)\s*\+\s*1\);/s,
    );
    expect(workspaceCss).toMatch(
      /\.workspace-sidebar-view\s*\{[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;/s,
    );
    expect(workspaceCss).toMatch(
      /\.workspace-sidebar-backdrop\s*\{[^}]*z-index:\s*calc\(var\(--z-panel-overlay\)\s*\+\s*1\);/s,
    );
    expect(workspaceCss).toMatch(/:where\(\.workspace-sidebar--overlay\)\s*\{[^}]*max-width:/s);
    expect(workspaceCss).toMatch(
      /\.workspace-sidebar--overlay\s*\{[^}]*z-index:\s*calc\(var\(--z-panel-overlay\)\s*\+\s*2\);[^}]*isolation:\s*isolate;/s,
    );
    expect(sidebarCss).toMatch(
      /\.icon-rail\s*\{[^}]*z-index:\s*calc\(var\(--z-panel-overlay\)\s*\+\s*3\);/s,
    );
  });
});

describe('U3 P3-1: 开始前确认去裸 ep-UUID 与底部 composer 防裁切布局', () => {
  afterEach(cleanup);

  it('formatReadScopeDetailForAuthor 去除标题后的裸 ep-UUID，标题缺失时用安全占位替代', () => {
    const withAsciiParens =
      '目标：帝皇舞步踏碎死域 (ep-f694e194-da2c-44d6-ae32-d2295e825bd9)。可参考全书；计划和推测仍是计划和推测。未绑定实际认知时间';
    expect(formatReadScopeDetailForAuthor(withAsciiParens, '章节')).toBe(
      '目标：帝皇舞步踏碎死域。可参考全书；计划和推测仍是计划和推测。未绑定实际认知时间',
    );

    const withCjkParens =
      '目标：帝皇舞步踏碎死域（ep-f694e194-da2c-44d6-ae32-d2295e825bd9）。可参考全书。';
    expect(formatReadScopeDetailForAuthor(withCjkParens, '章节')).toBe(
      '目标：帝皇舞步踏碎死域。可参考全书。',
    );

    const titleMissing =
      '目标：ep-f694e194-da2c-44d6-ae32-d2295e825bd9（ep-f694e194-da2c-44d6-ae32-d2295e825bd9）。可参考全书。';
    const fallbackResult = formatReadScopeDetailForAuthor(titleMissing, '章节');
    expect(fallbackResult).toBe('目标：章节。可参考全书。');
    expect(fallbackResult).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);

    // fr-FR 合法冒号/分号前空格不得被误删，仅在 UUID 删除点局部收拢多余空白
    const frDetail =
      'Cible : La danse impériale (ep-f694e194-da2c-44d6-ae32-d2295e825bd9) ; portée : tout le livre.';
    expect(formatReadScopeDetailForAuthor(frDetail, 'Chapitre')).toBe(
      'Cible : La danse impériale ; portée : tout le livre.',
    );
    const frMissingTitle =
      'Cible : ep-f694e194-da2c-44d6-ae32-d2295e825bd9 (ep-f694e194-da2c-44d6-ae32-d2295e825bd9) ; portée : tout le livre.';
    expect(formatReadScopeDetailForAuthor(frMissingTitle, 'Chapitre')).toBe(
      'Cible : Chapitre ; portée : tout le livre.',
    );
  });

  it('WorkbenchExecutionQuestion 渲染阅读范围与目标清单时不暴露裸 36 位 ep-UUID，且不拼出重复 章节 · 章节', () => {
    const uuid = 'ep-f694e194-da2c-44d6-ae32-d2295e825bd9';
    const question: ExecutionQuestion = {
      id: 'q-exec-1',
      entryId: '21',
      text: '确认后将开始写第 2 章。',
      proposedScope: {
        taskId: 'req-2',
        goal: '正式落盘第 2 章《帝皇舞步踏碎死域》',
        targets: [
          { domain: 'chapter', id: uuid },
          { domain: 'chapter', id: '第02章.md' },
        ],
        toolIds: ['write_chapter'],
        termination: { kind: 'task', taskId: 'req-2' },
      },
      readContextQuestion: {
        ref: {
          projectPath: '/teio',
          sessionId: 's1',
          conversationId: '1',
          entryId: '21',
          questionId: 'read-2',
          sha256: 'b'.repeat(64),
        },
        question: '本次查询和写作的阅读范围',
        candidates: [
          {
            headline: '第 2 集阅读范围',
            detail: `目标：帝皇舞步踏碎死域 (${uuid})。可参考全书；计划和推测仍是计划和推测。未绑定实际认知时间`,
          },
        ],
        choices: [
          {
            episodeId: uuid,
            selection: { version: 1, hBoundary: 'target-chapter', pov: 'omniscient' },
          },
        ],
      },
    };

    const { container, rerender } = render(
      <WorkbenchExecutionQuestion
        locale="zh-CN"
        question={question}
        pending={false}
        onAnswer={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        '目标：帝皇舞步踏碎死域。可参考全书；计划和推测仍是计划和推测。未绑定实际认知时间',
      ),
    ).toBeVisible();
    expect(container.textContent).not.toContain(uuid);
    expect(container.textContent).not.toContain('章节 · 章节');
    const scopeToggle = container.querySelector(
      '.workbench-scope-details > button',
    ) as HTMLButtonElement;
    fireEvent.click(scopeToggle);
    const itemsZh = Array.from(container.querySelectorAll('.workbench-scope-details li')).map(
      (li) => li.textContent,
    );
    expect(itemsZh).toEqual(['章节', '章节 · 第02章.md']);

    rerender(
      <WorkbenchExecutionQuestion
        locale="en-US"
        question={question}
        pending={false}
        onAnswer={vi.fn()}
      />,
    );
    expect(container.textContent).not.toContain('Chapter · Chapter');
    const itemsEn = Array.from(container.querySelectorAll('.workbench-scope-details li')).map(
      (li) => li.textContent,
    );
    expect(itemsEn).toEqual(['Chapter', 'Chapter · 第02章.md']);
  });

  it('CSS 纵向 flex 契约：确认卡单层滚动不压扁正文，多待答卡外层限高防底栏越界', () => {
    const workbenchCss = readCss('src/features/agent-panel/workbench.css');
    const agentPanelCss = readCss('src/features/agent-panel/agent-panel.css');

    expect(workbenchCss).toMatch(
      /\.workbench-question-host\s*\{[^}]*flex:\s*0 1 auto;[^}]*min-height:\s*0;[^}]*max-height:/s,
    );
    expect(workbenchCss).toMatch(
      /\.agent-question-card\.workbench-question\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/s,
    );
    expect(workbenchCss).toMatch(/\.workbench-question\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(workbenchCss).toMatch(
      /\.workbench-question\s+\.agent-question-card-question:not\(\.agent-msg-md\)\s*\{[^}]*max-height:\s*none;[^}]*overflow-y:\s*visible;/s,
    );
    expect(workbenchCss).toMatch(
      /\.workbench-question\s+\.agent-question-card-actions\s*\{[^}]*position:\s*sticky;/s,
    );
    expect(workbenchCss).toMatch(/\.agent-panel-header\.wb-header\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(agentPanelCss).toMatch(
      /\.agent-panel-main\s*\{[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/s,
    );
    expect(agentPanelCss).toMatch(/\.agent-input-area\s*\{[^}]*flex-shrink:\s*0;[^}]*max-height:/s);
    expect(agentPanelCss).toMatch(
      /\.agent-input-area\s*>\s*\.agent-question-card-stack\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto;/s,
    );
    expect(agentPanelCss).toMatch(
      /\.agent-input-area\s*>\s*\.agent-question-card\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto;/s,
    );
  });
});

describe('U3 P3-2: 方法论提问选项去除裸英文 snake_case slug 并保持提交值不变', () => {
  beforeEach(() => {
    apiMocks.resolveAgentQuestion.mockReset();
    apiMocks.resolveAgentQuestion.mockResolvedValue({});
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('纯函数精准识别并剥离裸技术 slug，不误伤中文标签、英文自然连字符题材词与正文内联词', () => {
    expect(isTechnicalSlug('adopt_existing_brief')).toBe(true);
    expect(isTechnicalSlug('co_create_brief')).toBe(true);
    expect(isTechnicalSlug('adopt_lore_tags')).toBe(true);
    expect(isTechnicalSlug('adopt-existing-brief')).toBe(true);
    expect(isTechnicalSlug('[co_create_brief]')).toBe(true);
    expect(isTechnicalSlug('阻碍·人为谋略')).toBe(false);
    expect(isTechnicalSlug('Plot Twist')).toBe(false);
    expect(isTechnicalSlug('Co-op')).toBe(false);
    expect(isTechnicalSlug('Enemies-to-Lovers')).toBe(false);
    expect(isTechnicalSlug('Slice-of-Life')).toBe(false);
    expect(isTechnicalSlug('Coming-of-Age')).toBe(false);
    expect(isTechnicalSlug('step-by-step')).toBe(false);
    expect(isTechnicalSlug('one-on-one')).toBe(false);

    expect(sanitizeCandidateAxisTag('adopt_existing_brief')).toBeUndefined();
    expect(sanitizeCandidateAxisTag('adopt-existing-brief')).toBeUndefined();
    expect(sanitizeCandidateAxisTag('阻碍·人为谋略')).toBe('阻碍·人为谋略');
    expect(sanitizeCandidateAxisTag('Enemies-to-Lovers')).toBe('Enemies-to-Lovers');
    expect(sanitizeCandidateAxisTag('Slice-of-Life')).toBe('Slice-of-Life');
    expect(sanitizeCandidateAxisTag('Coming-of-Age')).toBe('Coming-of-Age');
    expect(sanitizeCandidateAxisTag('step-by-step')).toBe('step-by-step');
    expect(sanitizeCandidateAxisTag('one-on-one')).toBe('one-on-one');

    expect(cleanCandidateHeadlineForAuthor('[co_create_brief] 由你引导我快速敲定核心卖点')).toBe(
      '由你引导我快速敲定核心卖点',
    );
    expect(cleanCandidateHeadlineForAuthor('直接沿用现有立书简介 (adopt_existing_brief)')).toBe(
      '直接沿用现有立书简介',
    );
    expect(cleanCandidateHeadlineForAuthor('**方向一**：直接改写 `chapter_02`\\n立即动笔')).toBe(
      '方向一：直接改写 chapter_02 立即动笔',
    );

    expect(sanitizeCandidateDetailForAuthor('adopt_lore_tags')).toBeUndefined();
    expect(
      sanitizeCandidateDetailForAuthor('[adopt_lore_tags] 自动从已确认世界设定提炼题材标签'),
    ).toBe('自动从已确认世界设定提炼题材标签');
  });

  it('CandidateQuestionCard 隐藏裸 snake_case 副文案/标签，同时提交原 candidate index 不变', async () => {
    useAppStore.getState().resetAgentForProjectSwitch();
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'Teio', path: '/teio', type: 'novel' },
    } as any);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      agentSessionId: 'sess-u3',
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      pendingQuestionsBySession: {
        'sess-u3': [
          {
            questionId: 'q-method-1',
            question: '开写第 2 章前，希望如何补齐立书简介？',
            candidates: [
              {
                headline: '[co_create_brief] 由你引导我快速敲定核心卖点、题材与基调（推荐）',
                axisTag: 'co_create_brief',
                detail: 'co_create_brief',
              },
              {
                headline: '直接沿用现有立书简介（adopt_existing_brief）',
                axisTag: 'adopt_existing_brief',
                detail: '[adopt_existing_brief] 复用已保存的简介设定，不重新追问。',
              },
              {
                headline: '从已有设定自动提炼题材标签',
                axisTag: 'adopt_lore_tags',
                detail: 'adopt_lore_tags',
              },
            ],
            createdAt: 1,
          } satisfies PendingQuestionView,
        ],
      },
      submittingQuestionIds: {},
      agentMessages: [],
    } as any);

    const { container } = render(<CandidateQuestionCard />);

    expect(screen.getByText('由你引导我快速敲定核心卖点、题材与基调（推荐）')).toBeInTheDocument();
    expect(screen.getByText('直接沿用现有立书简介')).toBeInTheDocument();
    expect(screen.getByText('从已有设定自动提炼题材标签')).toBeInTheDocument();

    // 裸 snake_case slug 绝不出现在页面文本或 axisTag 芯片中
    expect(container.textContent).not.toContain('co_create_brief');
    expect(container.textContent).not.toContain('adopt_existing_brief');
    expect(container.textContent).not.toContain('adopt_lore_tags');
    expect(container.querySelectorAll('.agent-question-candidate-axis')).toHaveLength(0);

    // 仅第 2 项拥有实质中文说明，因此只出现 1 个展开箭头（纯 slug 的 detail 不产生空展开钮）
    const toggles = container.querySelectorAll('.agent-question-candidate-detail-toggle');
    expect(toggles).toHaveLength(1);
    await userEvent.click(toggles[0]!);
    expect(screen.getByText('复用已保存的简介设定，不重新追问。')).toBeInTheDocument();
    expect(container.textContent).not.toContain('adopt_existing_brief');

    // 选中第 2 项并提交，仍按原始 candidate index=1 精确提交
    await userEvent.click(screen.getByRole('radio', { name: '直接沿用现有立书简介' }));
    await userEvent.click(screen.getByRole('button', { name: '提交答案' }));
    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
      'sess-u3',
      'q-method-1',
      { kind: 'candidate', index: 1 },
      undefined,
    );
  });

  it('多张并行待答卡收口在 .agent-question-card-stack 容器中，同时保留英文自然连字符 axisTag 芯片', () => {
    useAppStore.getState().resetAgentForProjectSwitch();
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'Teio', path: '/teio', type: 'novel' },
      resolvedLocale: 'en-US',
      agentSessionId: 'sess-u3-multi',
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      pendingQuestionsBySession: {
        'sess-u3-multi': [
          {
            questionId: 'q-m-1',
            question: 'Pick a trope direction',
            candidates: [
              { headline: 'Rivals warm up', axisTag: 'Enemies-to-Lovers' },
              { headline: 'Daily warmth', axisTag: 'Slice-of-Life' },
            ],
            createdAt: 1,
          } satisfies PendingQuestionView,
          {
            questionId: 'q-m-2',
            question: 'Pick a pacing style',
            candidates: [
              { headline: 'Gradual build', axisTag: 'step-by-step' },
              { headline: 'Hidden slug', axisTag: 'adopt-existing-brief' },
            ],
            createdAt: 2,
          } satisfies PendingQuestionView,
        ],
      },
      submittingQuestionIds: {},
      agentMessages: [],
    } as any);

    const { container } = render(<CandidateQuestionCard />);
    const stack = container.querySelector('.agent-question-card-stack');
    expect(stack).not.toBeNull();
    expect(stack?.querySelectorAll(':scope > .agent-question-card')).toHaveLength(2);
    expect(screen.getByText('Enemies-to-Lovers')).toBeInTheDocument();
    expect(screen.getByText('Slice-of-Life')).toBeInTheDocument();
    expect(screen.getByText('step-by-step')).toBeInTheDocument();
    expect(container.textContent).not.toContain('adopt-existing-brief');
  });
});
