/**
 * F-504（dogfood R5）：对话流两个强制滚底场景（无视 pin/unpin 贴底跟随语义）。
 *
 * 场景 1 用户发送消息后强制滚底：发信组件（AgentInput 提交 / 空态 chip / 重试钮）与
 * 滚动容器不同组件——以「消息入流」（sendAgentMessage 过闸后追加真人 user 消息）为
 * 信号通道，零新全局。用例以离底 4600px（远超 160px pin 判定带）布景并派发 scroll
 * 事件进入 unpinned 态（用户上滚读历史）——该状态下贴底跟随结构性不触发，任何
 * scrollIntoView 调用必来自强制通道。
 * 场景 2 提问卡挂载时强制滚底（smooth）：提问卡模态接管输入面（AgentInput 渲染），
 * 卡出现时用户可能在任意滚动位置——经既有 store 通道 pendingQuestionsBySession 观测
 * 当前视图会话 0→>0 挂载沿。
 * 两场景执行时都重置 pinned=true（F-504 复查：强制滚底后追加恢复贴底跟随，回归锚在
 * agentMessagesPinFollow.test.tsx）；非 user 追加在 unpinned 态不滚（上滚读历史不被
 * 打扰的让位语义）。
 *
 * jsdom 无布局——容器 scrollHeight/clientHeight 定值 + scrollIntoView prototype mock
 * （mirror agentStreamingUi.test.tsx 形态）；pin 态经手动 dispatch scroll 事件驱动。
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { useAppStore } from '../src/shared/store/appStore';
import type { PendingQuestionView } from '../src/shared/store/agentDiffSlice';
import type { AgentMessage } from '../src/shared/store/agentSlice';

let scrollIntoView: ReturnType<typeof vi.fn>;
let originalScrollIntoView: unknown;

/**
 * 离底 4600px（> 160 pin 判定带）+ 派发 scroll 事件——容器进入「用户上滚读历史」的
 * unpinned 态：贴底跟随结构性不触发，滚底只可能来自 F-504 强制通道。
 */
function instrumentContainerFarFromBottom(): void {
  const el = document.querySelector('.agent-messages') as HTMLElement;
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 5000 });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 });
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => 0, set: () => {} });
  el.dispatchEvent(new Event('scroll'));
}

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

function baseMessages(): AgentMessage[] {
  return [
    msg({ id: 'u1', role: 'user', content: '开场' }),
    msg({ id: 'a1', role: 'assistant', content: '回复' }),
  ];
}

function question(id: string): PendingQuestionView {
  return {
    questionId: id,
    question: '这场戏用哪种信息差方向？',
    candidates: [{ headline: '读者知角色不知' }, { headline: '角色知读者不知' }],
    createdAt: 1700000000,
  };
}

beforeEach(() => {
  scrollIntoView = vi.fn();
  // setup.ts 在 HTMLElement.prototype 装了 no-op scrollIntoView（jsdom 未实现）——mock
  // 必须盖在同一层，afterEach 还原（mirror agentStreamingUi.test.tsx）。
  originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  (HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView =
    scrollIntoView;
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activeSessionRunning: false,
    agentRunStates: {},
    agentSessionId: 'session-1',
    sendAgentMessage: vi.fn(),
    truncateAgentMessages: vi.fn(),
    pendingQuestionsBySession: {},
  } as any);
});

afterEach(() => {
  cleanup();
  (HTMLElement.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView =
    originalScrollIntoView;
  vi.restoreAllMocks();
});

describe('F-504 场景 1：用户发送消息后强制滚底', () => {
  it('同会话追加真人 user 消息 → 强制滚底（离底 4600px，贴底闸门结构上不可达）', () => {
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    instrumentContainerFarFromBottom();
    const baseline = scrollIntoView.mock.calls.length;

    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'u2', role: 'user', content: '下一句' })]}
        loading={false}
        error={null}
      />,
    );
    expect(scrollIntoView.mock.calls.length).toBe(baseline + 1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'smooth' });
  });

  it('同会话追加 assistant 消息（unpinned 上滚让位态）→ 不强制滚底', () => {
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    instrumentContainerFarFromBottom();
    const baseline = scrollIntoView.mock.calls.length;

    rerender(
      <AgentMessages
        messages={[...baseMessages(), msg({ id: 'a2', role: 'assistant', content: '续写' })]}
        loading={false}
        error={null}
      />,
    );
    expect(scrollIntoView.mock.calls.length).toBe(baseline);
  });

  it('合成 user 消息（length 续写）追加不强制滚底（非用户发送，不打扰读历史）', () => {
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    instrumentContainerFarFromBottom();
    const baseline = scrollIntoView.mock.calls.length;

    rerender(
      <AgentMessages
        messages={[
          ...baseMessages(),
          msg({ id: 'syn', role: 'user', content: 'Continue from where you left off.' }),
        ]}
        loading={false}
        error={null}
      />,
    );
    expect(scrollIntoView.mock.calls.length).toBe(baseline);
  });

  it('session_state_note 状态注记追加不强制滚底（user-role 系统广播非用户发送）', () => {
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    instrumentContainerFarFromBottom();
    const baseline = scrollIntoView.mock.calls.length;

    rerender(
      <AgentMessages
        messages={[
          ...baseMessages(),
          msg({ id: 'note', role: 'user', kind: 'session_state_note', content: '状态注记' }),
        ]}
        loading={false}
        error={null}
      />,
    );
    expect(scrollIntoView.mock.calls.length).toBe(baseline);
  });

  it('会话切换（sid + 整表置换同帧落 store）不触发强制滚底（落底归会话切换 effect）', () => {
    const { rerender } = render(
      <AgentMessages messages={baseMessages()} loading={false} error={null} />,
    );
    instrumentContainerFarFromBottom();
    const baseline = scrollIntoView.mock.calls.length;

    // mirror 真实 switchAgentSession：agentSessionId 与 agentMessages 同一次 set →
    // 单个 React 提交（store 更新与父层新 props 同帧），sidChanged 守卫在该提交内跳过。
    act(() => {
      useAppStore.setState({ agentSessionId: 'session-2' } as any);
      rerender(
        <AgentMessages
          messages={[
            ...baseMessages(),
            msg({ id: 'u9', role: 'user', content: '历史里的真人消息' }),
            msg({ id: 'a9', role: 'assistant', content: '历史回复' }),
          ]}
          loading={false}
          error={null}
        />,
      );
    });
    expect(scrollIntoView.mock.calls.length).toBe(baseline);
  });
});

describe('F-504 场景 2：提问卡挂载时强制滚底', () => {
  it('pendingQuestionsBySession 0→1（卡挂载沿）→ 强制 scrollIntoView smooth', () => {
    render(<AgentMessages messages={baseMessages()} loading={false} error={null} />);
    instrumentContainerFarFromBottom();
    const baseline = scrollIntoView.mock.calls.length;

    act(() => {
      useAppStore.setState({
        pendingQuestionsBySession: { 'session-1': [question('q1')] },
      } as any);
    });
    expect(scrollIntoView.mock.calls.length).toBe(baseline + 1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'smooth' });
  });

  it('多槽追问 1→2（卡已在场）不重复滚底', () => {
    render(<AgentMessages messages={baseMessages()} loading={false} error={null} />);
    instrumentContainerFarFromBottom();
    act(() => {
      useAppStore.setState({
        pendingQuestionsBySession: { 'session-1': [question('q1')] },
      } as any);
    });
    const baseline = scrollIntoView.mock.calls.length;

    act(() => {
      useAppStore.setState({
        pendingQuestionsBySession: { 'session-1': [question('q1'), question('q2')] },
      } as any);
    });
    expect(scrollIntoView.mock.calls.length).toBe(baseline);
  });

  it('提问解决 1→0（卡卸载）不触发滚底', () => {
    render(<AgentMessages messages={baseMessages()} loading={false} error={null} />);
    instrumentContainerFarFromBottom();
    act(() => {
      useAppStore.setState({
        pendingQuestionsBySession: { 'session-1': [question('q1')] },
      } as any);
    });
    const baseline = scrollIntoView.mock.calls.length;

    act(() => {
      useAppStore.setState({ pendingQuestionsBySession: { 'session-1': [] } } as any);
    });
    expect(scrollIntoView.mock.calls.length).toBe(baseline);
  });

  it('切换进已有提问的会话（sid + 提问同帧落 store）不重复滚底（会话切换 effect 负责落底）', () => {
    render(<AgentMessages messages={baseMessages()} loading={false} error={null} />);
    instrumentContainerFarFromBottom();
    const baseline = scrollIntoView.mock.calls.length;

    act(() => {
      useAppStore.setState({
        agentSessionId: 'session-2',
        pendingQuestionsBySession: { 'session-2': [question('q9')] },
      } as any);
    });
    expect(scrollIntoView.mock.calls.length).toBe(baseline);
  });
});
