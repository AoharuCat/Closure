import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';

beforeEach(() =>
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activeSessionRunning: false,
    agentRunStates: {},
    agentSessionId: 'session-1',
    sendAgentMessage: vi.fn(),
    truncateAgentMessages: vi.fn(),
  }),
);
afterEach(cleanup);

describe('actual chapter result presentation', () => {
  it.each([
    ['workbench-chapter-draft', '未写入正文'],
    ['workbench-chapter-recovery', '写入结果待核实'],
    ['workbench-chapter-refused', '写入已阻止'],
  ])('keeps %s distinct from a saved manuscript, with full original output', (type, label) => {
    const { container } = render(
      <AgentToolCard
        result={{
          toolName: 'write_chapter',
          output: '保留完整候选；不自动重跑。',
          metadata: { type },
        }}
      />,
    );
    expect(screen.getByText(label)).toBeTruthy();
    expect(container.querySelector('.agent-tool-card-status')).toBeNull();
    fireEvent.click(container.querySelector('.agent-tool-card-header')!);
    expect(screen.getByText('保留完整候选；不自动重跑。')).toBeTruthy();
    expect(screen.queryByText('正文已保存')).toBeNull();
  });

  it('shows body persistence only for the producer applied + confirmed result, without claiming all stages completed', () => {
    render(
      <AgentToolCard
        result={{
          toolName: 'write_chapter',
          output: '正文已落盘；后续资料仍需核对。',
          metadata: {
            type: 'workbench-chapter-landed',
            applied: true,
            chapterId: 'chapter-1',
            nativeLeafDisposition: { status: 'confirmed' },
          },
        }}
      />,
    );
    expect(screen.getByText('正文已保存')).toBeTruthy();
    expect(screen.queryByText('已完成')).toBeNull();
  });

  it.each([
    { applied: true },
    { applied: true, chapterId: 'chapter-1', nativeLeafDisposition: { status: 'unknown' } },
    { applied: false, chapterId: 'chapter-1', nativeLeafDisposition: { status: 'confirmed' } },
  ])('does not infer persistence from an incomplete or unsettled result', (metadata) => {
    render(
      <AgentToolCard
        result={{
          toolName: 'write_chapter',
          metadata: { type: 'workbench-chapter-landed', ...metadata },
        }}
      />,
    );
    expect(screen.getByText('写入结果待核实')).toBeTruthy();
    expect(screen.queryByText('正文已保存')).toBeNull();
  });

  it('retains outcome status when real message routing selects the Reader-Audit presentation', () => {
    const message = {
      id: 'tool-result',
      role: 'tool',
      content: '',
      createdAt: 1,
      toolResults: [
        {
          toolCallId: 'call-1',
          toolName: 'write_chapter',
          output: '完整的创作问题与原文。',
          metadata: {
            type: 'workbench-chapter-draft',
            findings: {
              source: 'reader-audit',
              route: 'escalate_user',
              chapterId: 'chapter-1',
              items: [{ explanation: '角色选择仍需作者决定', quote: '原句', location: '第1章' }],
            },
          },
        },
      ],
    } as AgentMessage;
    const { container } = render(
      <AgentMessages messages={[message]} loading={false} error={null} />,
    );
    const traceHeader = container.querySelector('.agent-trace-summary-header');
    if (traceHeader) fireEvent.click(traceHeader);
    expect(screen.getByText('未写入正文')).toBeTruthy();
    fireEvent.click(screen.getByText('未写入正文'));
    expect(screen.getByText('完整的创作问题与原文。')).toBeTruthy();
  });

  it.each([null, 'not-an-array', { path: 'bad' }, [null, 4]])(
    'malformed image metadata does not erase the tool result',
    (paths) => {
      const { container } = render(
        <AgentToolCard
          result={{ toolName: 'read_file', output: '真实工具原文', metadata: { paths } }}
        />,
      );
      fireEvent.click(container.querySelector('.agent-tool-card-header')!);
      expect(screen.getByText('真实工具原文')).toBeTruthy();
      expect(container.querySelector('img')).toBeNull();
    },
  );
});
