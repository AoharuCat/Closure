/**
 * 09-29 UI 美化 W3（design §6.1 / §7.2 / PRD R3.2 / R4.2–R4.4 / R12）：工作台外壳。
 *
 * 只锁外壳契约（逻辑/分流由既有测试守护）：
 * - 欢迎卡：头像 + 问候 + 阶段标题；chip 仍是卡内唯一按钮（数量与阶段一致），loading 零 chip；
 * - 消息身份行：leader = 助手头像 + 助手名；子代理 = 角色图标头像；hover 时间元素；
 *   用户消息「你」标签保留（读屏）+ 时间；
 * - 消息入场：只给增量到达的消息挂 closure-agent-msg-enter（首轮装载 / 批量装载不播）；
 * - Composer：closure-glass 外壳、圆形发送钮 + 星芒宿主；只读横幅态同样是玻璃外壳；
 * - 展开态侧边立绘：仅 agentExpanded 渲染、aria-hidden；「显示立绘」关闭不渲染；窄栏不渲染。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000000, ...partial } as AgentMessage;
}

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { closureDesktop: unknown }).closureDesktop = {
    agent: { abortAgentRun: vi.fn() },
  };
  useAppStore.setState({
    resolvedLocale: 'en-US',
    activeSessionRunning: false,
    agentRunStates: {},
    agentSessionId: 'session-1',
    agentError: null,
    sendAgentMessage: vi.fn(async () => true),
    truncateAgentMessages: vi.fn(async () => ({ ok: true })),
    projectDocumentHydrated: true,
    novelChapters: [],
    creativeFields: {},
    pendingQuestionsBySession: {},
    pendingToolConfirmBySession: {},
    agentViewReadonly: false,
  } as never);
});

afterEach(() => cleanup());

describe('欢迎卡（AgentWelcome）', () => {
  it('头像 + 问候 + 阶段标题；chip 仍是卡内唯一按钮', () => {
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    const empty = document.querySelector('.agent-messages-empty') as HTMLElement;
    expect(empty.classList.contains('closure-agent-welcome')).toBe(true);
    expect(within(empty).getByText("Hi, I'm Closure")).toBeInTheDocument();
    expect(within(empty).getByText('What do you want to write?')).toBeInTheDocument();
    expect(empty.querySelector('.closure-agent-avatar')?.getAttribute('aria-hidden')).toBe('true');
    expect(within(empty).getAllByRole('button')).toHaveLength(3);
  });

  it('loading 阶段：中性标题、零 chip（不虚构阶段）', () => {
    useAppStore.setState({ projectDocumentHydrated: false } as never);
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    const empty = document.querySelector('.agent-messages-empty') as HTMLElement;
    expect(within(empty).queryAllByRole('button')).toHaveLength(0);
  });
});

describe('消息外壳（身份行 / 用户气泡 / 入场）', () => {
  it('工作台 v2：消息流内不渲染常驻头像，保留读屏标签并在悬停元信息行提供时间与操作', () => {
    const { container } = render(
      <AgentMessages
        messages={[
          msg({ id: 'a1', role: 'assistant', content: 'Hello there.' }),
          msg({ id: 'a2', role: 'assistant', content: '[subagent:researcher] Report done.' }),
        ]}
        loading={false}
        error={null}
      />,
    );
    const [leader, child] = Array.from(container.querySelectorAll('.agent-msg-assistant'));
    expect(leader.querySelector('.closure-agent-avatar')).toBeNull();
    expect(leader.querySelector('.agent-msg-label')?.textContent).toBe('Closure');
    const leaderMeta = leader.querySelector('.agent-msg-meta') as HTMLElement;
    expect(leaderMeta).not.toBeNull();
    expect(leaderMeta.querySelector('time.agent-msg-time')?.getAttribute('dateTime')).toBe(
      new Date(1700000000000).toISOString(),
    );
    expect(child.querySelector('.closure-agent-avatar')).toBeNull();
  });

  it('用户消息：「你」标签保留给读屏 + 时间元素；秒级 createdAt 也能格式化', () => {
    const { container } = render(
      <AgentMessages
        messages={[msg({ id: 'u1', role: 'user', content: 'hi', createdAt: 1700000000 })]}
        loading={false}
        error={null}
      />,
    );
    const user = container.querySelector('.agent-msg-user') as HTMLElement;
    expect(user.querySelector('.agent-msg-label')?.textContent).toBe('You');
    expect(user.querySelector('time.agent-msg-time')?.getAttribute('dateTime')).toBe(
      new Date(1700000000 * 1000).toISOString(),
    );
  });

  it('入场动画只给增量到达的消息：首轮装载不播，之后单条追加才播', () => {
    const first = [msg({ id: 'u1', role: 'user', content: 'one' })];
    const { container, rerender } = render(
      <AgentMessages messages={first} loading={false} error={null} />,
    );
    expect(container.querySelector('.closure-agent-msg-enter')).toBeNull();

    rerender(
      <AgentMessages
        messages={[...first, msg({ id: 'a1', role: 'assistant', content: 'two' })]}
        loading={false}
        error={null}
      />,
    );
    const entering = container.querySelectorAll('.closure-agent-msg-enter');
    expect(entering).toHaveLength(1);
    expect(entering[0].classList.contains('agent-msg-assistant')).toBe(true);
  });

  it('批量装载（一次到达 >2 条）不播入场', () => {
    const { container, rerender } = render(
      <AgentMessages messages={[]} loading={false} error={null} />,
    );
    rerender(
      <AgentMessages
        messages={[
          msg({ id: 'u1', role: 'user', content: 'a' }),
          msg({ id: 'a1', role: 'assistant', content: 'b' }),
          msg({ id: 'u2', role: 'user', content: 'c' }),
        ]}
        loading={false}
        error={null}
      />,
    );
    expect(container.querySelector('.closure-agent-msg-enter')).toBeNull();
  });

  it('思考中占位：单行 StatusIndicator + ShinyText（无重复头像，替代旧三点与重复底栏）', () => {
    const { container } = render(
      <AgentMessages
        messages={[msg({ id: 'u1', role: 'user', content: 'go' })]}
        loading
        error={null}
      />,
    );
    const row = container.querySelector('.agent-turn-thinking-row') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.querySelector('.closure-status-indicator--running')).not.toBeNull();
    expect(row.querySelector('.closure-agent-avatar')).toBeNull();
    expect(row.textContent).toContain('Thinking…');
  });

  it('元信息底栏样式解除 .agent-msg-time 隐身锁并统一模型与分隔点对齐', () => {
    const css = readFileSync(
      resolve(__dirname, '../src/features/agent-panel/agent-panel.css'),
      'utf8',
    );
    expect(css).toMatch(/\.agent-msg-meta\s+\.agent-msg-time\s*\{[^}]*opacity:\s*1\s*;/s);
    expect(css).toMatch(
      /\.agent-msg-meta\s+\.agent-msg-generated-by\s*\{[^}]*align-self:\s*center\s*;/s,
    );
    expect(css).toMatch(/\.agent-msg-meta-sep:last-child\s*\{[^}]*display:\s*none\s*;/s);
  });

  it('无可用操作时不因空撤销槽渲染悬空尾点，有撤销快照时才挂载撤销操作', async () => {
    const { container, rerender } = render(
      <AgentMessageItem
        message={msg({
          id: 'a-no-actions',
          role: 'assistant',
          content: '',
          generatedBy: { keyId: 'k1', modelId: 'gemini-4-neon-xhigh' },
        })}
      />,
    );
    const metaNoBridge = container.querySelector('.agent-msg-meta') as HTMLElement;
    expect(metaNoBridge).not.toBeNull();
    expect(metaNoBridge.querySelectorAll('.agent-msg-meta-sep')).toHaveLength(1);
    expect(metaNoBridge.lastElementChild?.classList.contains('agent-msg-meta-sep')).toBe(false);
    expect(metaNoBridge.lastElementChild?.tagName.toLowerCase()).toBe('time');

    const listTurnWriteJournals = vi.fn(async () => ({ entries: [] as unknown[] }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      agent: {
        abortAgentRun: vi.fn(),
        listTurnWriteJournals,
        executeTurnReverseUndo: vi.fn(),
      },
      project: {
        previewEntityRename: vi.fn(),
        executeEntityRename: vi.fn(),
        undoEntityRename: vi.fn(),
      },
    };
    await act(async () => {
      useAppStore.setState({
        currentProject: {
          projectId: 'p1',
          name: 'Book',
          path: 'C:/books/meta-book',
          type: 'novel',
        },
      } as never);
      useAppStore.setState({ agentSessionId: 'session-1' } as never);
    });
    listTurnWriteJournals.mockClear();

    rerender(
      <AgentMessageItem
        message={msg({
          id: 'a-empty-undo',
          turnRequestId: 'turn-empty-undo',
          role: 'assistant',
          content: '',
          generatedBy: { keyId: 'k1', modelId: 'gemini-4-neon-xhigh' },
        })}
      />,
    );
    await waitFor(() => expect(listTurnWriteJournals).toHaveBeenCalledTimes(1));
    const metaEmptyUndo = container.querySelector('.agent-msg-meta') as HTMLElement;
    expect(metaEmptyUndo.querySelectorAll('.agent-msg-meta-sep')).toHaveLength(1);
    expect(metaEmptyUndo.lastElementChild?.classList.contains('agent-msg-meta-sep')).toBe(false);

    listTurnWriteJournals.mockClear();
    listTurnWriteJournals.mockResolvedValue({
      entries: [{ entryId: 'e1', targetPath: 'chapters/ch1.md', existedBefore: true }],
    });
    rerender(
      <AgentMessageItem
        message={msg({
          id: 'a-has-undo',
          turnRequestId: 'turn-undo-1',
          role: 'assistant',
          content: '',
          generatedBy: { keyId: 'k1', modelId: 'gemini-4-neon-xhigh' },
        })}
      />,
    );
    expect(await screen.findByTestId('turn-reverse-undo-btn-turn-undo-1')).toBeInTheDocument();
    expect(listTurnWriteJournals).toHaveBeenCalledTimes(1);
    expect(listTurnWriteJournals).toHaveBeenCalledWith({
      projectPath: 'C:/books/meta-book',
      sessionId: 'session-1',
      turnId: 'turn-undo-1',
    });
    const metaWithUndo = container.querySelector('.agent-msg-meta') as HTMLElement;
    expect(metaWithUndo.querySelectorAll('.agent-msg-meta-sep')).toHaveLength(2);
  });
});

describe('玻璃 Composer（AgentInput）', () => {
  it('外壳 closure-glass；圆形发送钮挂在星芒宿主内（aria-label 不变）', () => {
    const { container } = render(<AgentInput />);
    const area = container.querySelector('.agent-input-area') as HTMLElement;
    expect(area.classList.contains('closure-glass')).toBe(true);
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send.closest('.closure-agent-send-host')).not.toBeNull();
    expect(send.classList.contains('agent-input-btn--send')).toBe(true);
  });

  it('检视态只读横幅同样是玻璃外壳', () => {
    useAppStore.setState({ agentViewReadonly: true } as never);
    const { container } = render(<AgentInput />);
    expect(container.querySelector('.agent-input-area--readonly.closure-glass')).not.toBeNull();
  });

  it('已停止态：空输入框切换为柔和继续钮，输入文字或附带附件后无缝切回发送钮', async () => {
    const sendAgentMessage = vi.fn(async () => true);
    const resumeAgentTurn = vi.fn(async () => true);
    useAppStore.setState({
      agentSessionId: 'session-1',
      agentSessionStatus: 'aborted',
      runOutcomeBySession: { 'session-1': 'aborted' },
      agentError: null,
      activeSessionRunning: false,
      sessionSwitching: false,
      pendingAttachments: [],
      attachmentUploadStates: {},
      agentMessages: [
        msg({ id: 'u1', role: 'user', content: 'Continue chapter 1' }),
        msg({ id: 'a1', role: 'assistant', content: 'Partial...', kind: 'aborted_partial' }),
      ],
      sendAgentMessage,
      resumeAgentTurn,
    } as never);

    const { container } = render(<AgentInput />);
    const continueBtn = screen.getByTestId('agent-composer-continue-btn');
    expect(continueBtn.closest('.closure-agent-send-host')).not.toBeNull();
    expect(continueBtn.classList.contains('agent-input-btn--continue')).toBe(true);
    expect(continueBtn).toHaveAttribute('aria-label', 'Continue');
    expect(container.querySelector('.agent-input-btn--send')).toBeNull();

    // Blank Enter stays safe and never triggers resume
    const textarea = container.querySelector('.agent-input-textarea') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(resumeAgentTurn).not.toHaveBeenCalled();

    // Clicking Continue invokes resumeAgentTurn
    fireEvent.click(continueBtn);
    await waitFor(() => {
      expect(resumeAgentTurn).toHaveBeenCalledWith({ mode: 'continue', targetUserMessageId: 'u1' });
    });

    // Adding a pending attachment switches slot back to Send
    act(() => {
      useAppStore.setState({
        pendingAttachments: [
          { type: 'file', path: 'outline.md', label: 'outline.md', content: 'x' },
        ],
      } as never);
    });
    expect(screen.queryByTestId('agent-composer-continue-btn')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Send' }).classList.contains('agent-input-btn--send'),
    ).toBe(true);

    // Clearing attachments restores Continue, then typing text switches back to Send and sends new message
    act(() => {
      useAppStore.setState({ pendingAttachments: [] } as never);
    });
    expect(screen.getByTestId('agent-composer-continue-btn')).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: 'New instruction' } });
    expect(screen.queryByTestId('agent-composer-continue-btn')).toBeNull();
    const sendBtn = screen.getByRole('button', { name: 'Send' });
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(sendAgentMessage).toHaveBeenCalledWith('New instruction');
    });
  });
});

describe('展开态侧边立绘背景（R12）', () => {
  function seedPanel(overrides: Record<string, unknown>) {
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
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
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      pendingQuestionsBySession: {},
      pendingToolConfirmBySession: {},
      showPortraits: true,
      ...overrides,
    } as never);
  }

  it('展开态：对话区宿主内渲染 aria-hidden 立绘（e1 / backdrop / 右侧）', () => {
    seedPanel({ agentExpanded: true });
    const { container } = render(<AgentPanel />);
    const portrait = container.querySelector(
      '.agent-panel-main > .closure-portrait',
    ) as HTMLElement;
    expect(portrait).not.toBeNull();
    expect(portrait.getAttribute('aria-hidden')).toBe('true');
    expect(portrait.className).toContain('closure-portrait--backdrop');
    expect(portrait.className).toContain('closure-portrait--right');
    expect(portrait.getAttribute('data-portrait')).toBe('e1');
  });

  it('窄栏（非展开态）不渲染；「显示立绘」关闭时展开态也不渲染', () => {
    seedPanel({ agentExpanded: false });
    const narrow = render(<AgentPanel />);
    expect(narrow.container.querySelector('.closure-portrait')).toBeNull();
    narrow.unmount();

    seedPanel({ agentExpanded: true, showPortraits: false });
    const off = render(<AgentPanel />);
    expect(off.container.querySelector('.closure-portrait')).toBeNull();
  });
});
