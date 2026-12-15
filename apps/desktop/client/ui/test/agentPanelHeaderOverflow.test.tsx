/**
 * 工作台 v2 页头 + 后台任务胶囊 + 溢出菜单 + AgentAvatar 纯函数/组件测试。
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  (window as any).closureDesktop = {};
});

import { AgentAvatar } from '../src/features/agent-panel/AgentAvatar';
import { deriveAgentAvatarStatus } from '../src/features/agent-panel/agentAvatarStatus';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { MotionProvider } from '../src/shared/components/motion';
import { useAppStore } from '../src/shared/store/appStore';

describe('deriveAgentAvatarStatus（纯函数）', () => {
  it.each([
    [{ running: false, awaitingCount: 0, error: null }, 'idle'],
    [{ running: true, awaitingCount: 0, error: null }, 'thinking'],
    [{ running: true, awaitingCount: 1, error: null }, 'awaiting'],
    [{ running: false, awaitingCount: 2, error: 'agent.x' }, 'awaiting'],
    [{ running: false, awaitingCount: 0, error: 'agent.runFailed' }, 'error'],
    [{ running: true, awaitingCount: 0, error: 'stale error' }, 'thinking'],
    [{ running: false, awaitingCount: 0, error: '' }, 'idle'],
    [{ running: false, awaitingCount: Number.NaN, error: undefined }, 'idle'],
  ] as const)('%o → %s', (input, expected) => {
    expect(deriveAgentAvatarStatus(input)).toBe(expected);
  });
});

describe('AgentAvatar', () => {
  afterEach(() => cleanup());

  it('纯装饰：aria-hidden、空 alt；状态与尺寸进类名', () => {
    const { container } = render(<AgentAvatar status="thinking" size="lg" />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.getAttribute('aria-hidden')).toBe('true');
    expect(root.className).toContain('closure-agent-avatar--thinking');
    expect(root.className).toContain('closure-agent-avatar--lg');
    expect(root.className).not.toContain('closure-agent-avatar--breathing');
    expect(root.querySelector('img')?.getAttribute('alt')).toBe('');
    expect(root.querySelector('.closure-agent-avatar__dot')).toBeNull();
  });

  it('等待你：出现静态提示点；breathing 打开呼吸类', () => {
    const { container } = render(<AgentAvatar status="awaiting" breathing />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.getAttribute('data-status')).toBe('awaiting');
    expect(root.querySelector('.closure-agent-avatar__dot')).not.toBeNull();
    expect(root.className).toContain('closure-agent-avatar--breathing');
  });
});

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
  } as never);
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: 'session-1',
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    agentMessages: [],
    agentSkills: [],
    agentSkillError: null,
    loadAgentSkills: vi.fn().mockResolvedValue(undefined),
    loadAgentSessions: vi.fn().mockResolvedValue(undefined),
    skillPackages: [],
    skillPackagesLoading: false,
    loadSkillPackages: vi.fn().mockResolvedValue(undefined),
    agentParticipationGear: 'smart',
    agentCreationMode: false,
    agentExpanded: false,
    pendingQuestionsBySession: {},
    pendingToolConfirmBySession: {},
    bgTasksByChildSession: {},
    agentSessions: [],
    dcActivities: [],
    ...overrides,
  } as never);
}

let user: ReturnType<typeof userEvent.setup>;

const header = () => document.querySelector('.agent-panel-header') as HTMLElement;
const headerAvatar = () => header().querySelector('.closure-agent-avatar') as HTMLElement;

async function openOverflow() {
  await user.click(within(header()).getByRole('button', { name: 'More actions' }));
  return screen.findByRole('menu');
}

describe('AgentPanel 工作台 v2 页头 + 后台任务胶囊 + 溢出菜单', () => {
  beforeEach(() => {
    localStorage.clear();
    user = userEvent.setup();
    const bridge = window.closureDesktop as any;
    for (const key of Object.keys(bridge)) delete bridge[key];
    ((bridge as any).agent = {
      ...((bridge as any).agent ?? {}),
      ...{
        abortAgentRun: vi.fn(),
        listAgentBgTasks: vi.fn(async () => ({ tasks: [] })),
        listAgentSessions: vi.fn(async () => ({ sessions: [] })),
      },
    }),
      ((bridge as any).research = {
        ...((bridge as any).research ?? {}),
        ...{ activityList: vi.fn(async () => ({ activities: [] })) },
      }),
      ((bridge as any).workbench = {
        ...((bridge as any).workbench ?? {}),
        ...{
          readNativeWorkbench: vi.fn(async () => undefined),
          readNativeWorkbenchTarget: vi.fn(async () => undefined),
          listNativeWorkbenchMessages: vi.fn(async () => ({ messages: [] })),
          browseNativeWorkbenchDrafts: vi.fn(async () => ({ drafts: [] })),
        },
      }),
      bridge;
  });
  afterEach(() => cleanup());

  it('身份区：保留顶部头像 + 助手名 + 当前会话标题副标', () => {
    seedStore({
      agentSessions: [
        { id: 'session-1', title: '第 14 章 · 夜市伏击', updatedAt: 1, messageCount: 2 },
      ],
    });
    render(<AgentPanel />);
    expect(within(header()).getByText('Closure')).toBeInTheDocument();
    expect(within(header()).getByText('第 14 章 · 夜市伏击')).toBeInTheDocument();
    expect(headerAvatar()).not.toBeNull();
  });

  it('新会话 / 历史 / 展开 + 四模式胶囊（对话 / 草案 / 方法论 / 深度创作）在页头直接可见；查关联 / 创作模式开关 / 设置在更多菜单', () => {
    seedStore();
    render(<AgentPanel />);
    const h = within(header());
    for (const name of ['New conversation', 'History']) {
      const btn = h.getByRole('button', { name });
      expect(btn.getAttribute('title')).toBe(name);
    }
    const expand = h.getByRole('button', { name: 'Expand Workbench' });
    expect(expand.getAttribute('aria-pressed')).toBe('false');
    // 旧一级钮已迁走：头部不再直接出现这些按钮。
    expect(h.queryByRole('button', { name: 'Compact context' })).toBeNull();
    expect(h.queryByRole('button', { name: 'Methodology library' })).toBeNull();
    expect(h.queryByRole('button', { name: 'Settings' })).toBeNull();
    expect(header().querySelector('.agent-panel-gear')).toBeNull();
    const navigation = within(header()).getByRole('tablist', { name: 'Workbench navigation' });
    expect(within(navigation).getAllByRole('tab')).toHaveLength(4);
    for (const name of ['Chat', 'Drafts', 'Methods', 'Deep Creative']) {
      expect(within(navigation).getByRole('tab', { name })).toBeInTheDocument();
    }
    // 无后台任务时胶囊隐藏。
    expect(header().querySelector('.wb-task-capsule')).toBeNull();
  });

  it('溢出菜单：窄栏紧凑态可达 方法论库 / 深度创作，展开全宽态自动去重已可见顶栏标签，且子视图打开时不误高亮「对话」', async () => {
    seedStore({ agentCreationMode: true, agentExpanded: false });
    const { unmount } = render(<AgentPanel />);
    const menu = await openOverflow();
    const m = within(menu);
    expect(
      m.getByRole('menuitem', { name: 'Compact context' }).getAttribute('aria-disabled'),
    ).not.toBe('true');
    const creation = m.getByRole('menuitemcheckbox', { name: 'Creation mode' });
    expect(creation.getAttribute('aria-checked')).toBe('true');
    expect(m.getByRole('menuitem', { name: 'Search related' })).toBeInTheDocument();
    expect(m.queryByRole('menuitem', { name: 'Drafts' })).toBeNull();
    expect(m.getByRole('menuitem', { name: 'Methodology library' })).toBeInTheDocument();
    expect(m.getByRole('menuitem', { name: 'Deep Creative' })).toBeInTheDocument();
    expect(m.getByRole('menuitem', { name: 'Web research' })).toBeInTheDocument();
    expect(m.queryByRole('menuitem', { name: 'Settings' })).toBeNull();

    // 打开非顶栏标签子视图（查关联）时，顶栏「对话」不保留误导性选中态；点击「对话」可一键返回。
    await user.click(m.getByRole('menuitem', { name: 'Search related' }));
    const nav = within(header()).getByRole('tablist', { name: 'Workbench navigation' });
    const chatTab = within(nav).getByRole('tab', { name: 'Chat' });
    expect(chatTab.getAttribute('aria-selected')).toBe('false');
    await user.click(chatTab);
    expect(chatTab.getAttribute('aria-selected')).toBe('true');
    unmount();

    // 全宽展开态：四模式胶囊已在单行直接展示，溢出菜单去重隐藏 方法论库 / 深度创作。
    seedStore({ agentExpanded: true });
    render(<AgentPanel />);
    const wideMenu = await openOverflow();
    const wm = within(wideMenu);
    expect(wm.queryByRole('menuitem', { name: 'Methodology library' })).toBeNull();
    expect(wm.queryByRole('menuitem', { name: 'Deep Creative' })).toBeNull();
    expect(wm.getByRole('menuitem', { name: 'Search related' })).toBeInTheDocument();
    expect(wm.getByRole('menuitem', { name: 'Web research' })).toBeInTheDocument();
  });

  it('草案顶栏标签：支持 对话 <-> 草案 无损切换（保留输入框未发送内容），无项目时禁用', async () => {
    seedStore();
    const { unmount } = render(
      <MotionProvider>
        <AgentPanel />
      </MotionProvider>,
    );
    const composer = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    await user.type(composer, 'Unsent belltower scene notes');

    const nav = within(header()).getByRole('tablist', { name: 'Workbench navigation' });
    const chatTab = within(nav).getByRole('tab', { name: 'Chat' });
    const draftsTab = within(nav).getByRole('tab', { name: 'Drafts' });
    expect(chatTab.getAttribute('aria-selected')).toBe('true');
    expect(draftsTab.getAttribute('aria-selected')).toBe('false');

    await user.click(draftsTab);
    expect(draftsTab.getAttribute('aria-selected')).toBe('true');
    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'Drafts' })).toBeVisible();
    });
    expect(document.querySelector('.agent-panel-body--drafts')).not.toBeNull();

    await user.click(chatTab);
    expect(chatTab.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('.agent-panel-body--drafts')).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')).toBe(composer);
    expect(composer).toHaveValue('Unsent belltower scene notes');

    unmount();
    seedStore({ currentProject: null });
    render(<AgentPanel />);
    const disabledDraftsTab = within(
      within(header()).getByRole('tablist', { name: 'Workbench navigation' }),
    ).getByRole('tab', { name: 'Drafts' });
    expect(disabledDraftsTab).toBeDisabled();
  });

  it('示范沙盒模式（isSandboxShowcase）：保持 v2 顶栏四模式胶囊与只读标识一致，非对话标签禁用并挂载 ShowcaseReplayPanel', () => {
    seedStore({
      currentProject: {
        projectId: '00000',
        name: '魔法少女米浴',
        path: 'C:/Temp/showcase-sandbox/magical-girl-rice-shower',
        type: 'novel',
        isSandboxShowcase: true,
      },
    });
    render(<AgentPanel />);
    const h = within(header());
    expect(h.getByText('Demo · Read-only')).toBeInTheDocument();
    const nav = h.getByRole('tablist', { name: 'Workbench navigation' });
    expect(within(nav).getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    for (const disabledTabName of ['Drafts', 'Methods', 'Deep Creative']) {
      expect(within(nav).getByRole('tab', { name: disabledTabName })).toBeDisabled();
    }
    expect(screen.getByTestId('showcase-replay-panel')).toHaveAttribute(
      'data-tour-target',
      'tour-agent-replay',
    );
  });

  it('运行中：压缩与创作模式在菜单里 disabled', async () => {
    seedStore({ activeSessionRunning: true });
    render(<AgentPanel />);
    const menu = await openOverflow();
    expect(
      within(menu).getByRole('menuitem', { name: 'Compact context' }).getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      within(menu)
        .getByRole('menuitemcheckbox', { name: 'Creation mode' })
        .getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('keeps More actions reachable by keyboard and returns focus after Escape', async () => {
    seedStore();
    render(<AgentPanel />);
    const trigger = within(header()).getByRole('button', { name: 'More actions' });
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('menuitem', { name: 'Web research' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('后台任务胶囊：聚合运行中子代理与待回答他会话，支持展开 Popover 与收起为数字圆点', async () => {
    seedStore({
      bgTasksByChildSession: {
        'child-1': {
          taskId: 'bg_1',
          childSessionId: 'child-1',
          parentSessionId: 'session-1',
          role: 'researcher-agent',
          status: 'running',
          notify: 'toast',
          projectPath: 'I:/echo/project',
          startedAt: Date.now() - 30_000,
          updatedAt: Date.now(),
        },
      },
      agentSessions: [
        {
          id: 'session-1',
          title: 'Main',
          projectPath: 'I:/echo/project',
          updatedAt: 2,
          messageCount: 1,
        },
        {
          id: 'session-2',
          title: 'Worldbuilding',
          projectPath: 'I:/echo/project',
          updatedAt: 1,
          messageCount: 3,
        },
      ],
      pendingQuestionsBySession: {
        'session-2': [{ questionId: 'q1', question: 'Confirm setting?', candidates: [] }],
      },
    });
    render(<AgentPanel />);
    const capsule = within(header()).getByRole('button', {
      name: /Background tasks: 1 running, 1 need you/,
    });
    expect(capsule).toBeInTheDocument();
    expect(capsule.querySelector('.wb-task-capsule-wait')).not.toBeNull();

    await user.click(capsule);
    expect(await screen.findByText('Needs you')).toBeInTheDocument();
    expect(screen.getAllByText('Running').length).toBeGreaterThan(0);
    expect(screen.getByText('Worldbuilding')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Collapse' }));
    expect(capsule.className).toContain('is-minimized');
    // 点击收起态圆点恢复完整胶囊。
    await user.click(capsule);
    expect(capsule.className).not.toContain('is-minimized');
  });
});
