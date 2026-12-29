/**
 * R5-D D1 必改④（task 09-27-r5-d-dialogue-presentation）：心跳行抑制收窄——
 * 底部心跳行（R5-C R4，agent.toolPhaseProgress）仅在「流尾组 = 活跃 leader tool-run」时
 * 被组头取代（同帧让位防闪跳）；child 长阶段（toolPhase 计数含 child 事件——两数据源
 * 语义差由此隔离）心跳照旧。run 已停（历史检视）两者皆不显。
 *
 * 布景 mirror agentMessagesForceScroll.test.tsx：真实 AgentMessages + useAppStore.setState
 * 局部态；jsdom 无布局，只断言文本面（心跳行 / 组头「进行中」）。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

/** 空内容 toolCalls 帧（成员帧——组头取代其说话者芯片）。 */
const frame = (id: string): AgentMessage =>
  msg({ id, role: 'assistant', toolCalls: [{ id: `${id}-c`, name: 'search', arguments: '{}' }] });

const toolMsg = (id: string): AgentMessage =>
  msg({
    id,
    role: 'tool',
    toolResults: [{ toolCallId: `${id}-c`, toolName: 'search', output: 'ok' }],
  });

beforeEach(() => {
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activeSessionRunning: true,
    agentRunStates: {},
    agentSessionId: 'session-1',
    // 12 项 ≥ 10 阈值：无抑制时心跳行必显。
    toolPhase: { sid: 'session-1', count: 12, firstAt: 1700000000000, lastAt: 1700000005000 },
    sendAgentMessage: () => {},
    truncateAgentMessages: () => {},
    pendingQuestionsBySession: {},
  } as any);
});

afterEach(() => cleanup());

describe('R5-D D1 必改④ — 心跳行抑制（仅流尾 leader 工具轮组让位）', () => {
  it('流尾 = 活跃 leader 工具轮组 → 单一 TurnTrace 折叠头聚合状态与心跳（无重复底行）', () => {
    const { container } = render(
      <AgentMessages
        messages={[
          msg({ id: 'u1', role: 'user', content: '查一下' }),
          frame('f1'),
          toolMsg('t1'),
          frame('f2'),
          toolMsg('t2'),
        ]}
        loading={false}
        error={null}
      />,
    );
    const traceHeader = container.querySelector('.agent-trace-summary-header');
    expect(traceHeader).not.toBeNull();
    expect(container.querySelector('.agent-trace.is-running')).not.toBeNull();
    expect(traceHeader?.textContent).toMatch(/正在思考与执行.*搜索/);
    expect(container.querySelectorAll('.agent-tool-phase-hint')).toHaveLength(0);
  });

  it('child 事件垫尾（流尾组非工具轮）→ 活跃 TurnTrace 仍可见心跳提示', () => {
    const { container } = render(
      <AgentMessages
        messages={[
          msg({ id: 'u1', role: 'user', content: '写' }),
          frame('f1'),
          toolMsg('t1'),
          frame('f2'),
          toolMsg('t2'),
          // child 前缀 tool 消息非成员 → 打断工具轮，流尾组变 child/single——心跳照旧。
          msg({
            id: 'c9',
            role: 'tool',
            content: '[subagent:researcher-agent]',
            toolResults: [{ toolCallId: 'c9-c', toolName: 'search', output: 'x' }],
          }),
        ]}
        loading={false}
        error={null}
      />,
    );
    const traceHeader = container.querySelector('.agent-trace-summary-header');
    expect(traceHeader?.textContent).toMatch(/正在思考与执行/);
    expect(container.querySelector('.agent-trace.is-running')).not.toBeNull();
  });

  it('run 已停（历史检视工具轮组）→ 心跳行与「进行中」均不显', () => {
    useAppStore.setState({ activeSessionRunning: false } as any);
    render(
      <AgentMessages
        messages={[
          msg({ id: 'u1', role: 'user', content: '查一下' }),
          frame('f1'),
          toolMsg('t1'),
          frame('f2'),
          toolMsg('t2'),
        ]}
        loading={false}
        error={null}
      />,
    );
    expect(screen.queryByText(/仍在处理/)).toBeNull();
    expect(screen.queryByText('进行中')).toBeNull();
  });

  it('Turn 2 活跃时 Turn 1 历史工具步骤不得继续显示 is-running 动画', () => {
    const { container } = render(
      <AgentMessages
        messages={[
          msg({ id: 'u1', role: 'user', content: '第一轮', createdAt: 1000 }),
          frame('old-f1'),
          toolMsg('old-t1'),
          msg({ id: 'u2', role: 'user', content: '第二轮', createdAt: 2000 }),
          frame('new-f2'),
          toolMsg('new-t2'),
        ]}
        loading={false}
        error={null}
      />,
    );
    const traces = container.querySelectorAll('.agent-trace');
    expect(traces).toHaveLength(2);
    expect(traces[0]?.classList.contains('is-running')).toBe(false);
    expect(traces[0]?.querySelectorAll('.agent-trace-step--running')).toHaveLength(0);
    expect(traces[1]?.classList.contains('is-running')).toBe(true);
  });
});
