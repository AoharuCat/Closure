// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { create } from 'zustand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepInquiryProposalPayload, DeepInquiryRunSummary } from '@closure/shared-contracts';

const apiMocks = vi.hoisted(() => ({
  getSessionDeletePreview: vi.fn(async () => ({
    ok: true,
    draftCount: 0,
    draftTitles: [] as string[],
  })),
  deleteAgentSession: vi.fn(async (id: string) => ({ ok: true as const, deleted: [id] })),
  listAgentSessions: vi.fn(async () => [] as any[]),
  abortAgentRun: vi.fn(async () => true),
}));

vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/agent')>();
  return {
    ...actual,
    getSessionDeletePreview: (...args: unknown[]) =>
      apiMocks.getSessionDeletePreview(...(args as [])),
    deleteAgentSession: (...args: unknown[]) => apiMocks.deleteAgentSession(...(args as [string])),
    deleteSession: (...args: unknown[]) => apiMocks.deleteAgentSession(...(args as [string])),
    listAgentSessions: (...args: unknown[]) => apiMocks.listAgentSessions(...(args as [])),
    abortAgentRun: (...args: unknown[]) => apiMocks.abortAgentRun(...(args as [])),
  };
});

import { AgentHistory } from '../src/features/agent-panel/AgentHistory';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { extractDeepInquiryProposals } from '../src/features/agent-panel/DeepInquiryProposalCard';
import {
  getNarrativeReadTone,
  isScopePendingUsage,
  type NarrativeReadUsage,
} from '../src/features/agent-panel/narrativeReadUsage';
import { toolSummary } from '../src/features/agent-panel/toolMeta';
import { AssistantTurnTrace } from '../src/features/agent-panel/TurnTrace';
import { DeepInquiryRunListCard } from '../src/features/deep-creative/v2/DeepInquiryRunListCard';
import { translate } from '../src/shared/i18n/useI18n';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  type AgentDispatchState,
} from '../src/shared/store/agentEvents';
import { __clearAgentStreamBuffers } from '../src/shared/store/agentStreamBuffer';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import { useAppStore } from '../src/shared/store/appStore';

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

function makeProposal(
  overrides: Partial<DeepInquiryProposalPayload> = {},
): DeepInquiryProposalPayload {
  return {
    proposalId: 'prop-1',
    title: 'TFR原典全量摸排与机制考据',
    reasonSummary: '涉及多国线与机制交叉核验',
    rootQuestion: '梳理原典国策树与阵营走向',
    genrePreset: 'worldbuilding-progressive',
    estimatedMinutes: 5,
    suggestedSisters: 4,
    relatedDocsCount: 2,
    ...overrides,
  };
}

function makeUsage(overrides: Partial<NarrativeReadUsage> = {}): NarrativeReadUsage {
  return {
    version: 1,
    kind: 'story',
    status: 'unavailable',
    actualTime: 'unverified',
    gaps: ['read-context-cold-start-no-chapters'],
    ...overrides,
  };
}

const initialAppState = useAppStore.getState();

beforeEach(() => {
  cleanup();
  __clearAgentEventTracks();
  __clearAgentStreamBuffers();
  for (const fn of Object.values(apiMocks)) fn.mockClear();
  apiMocks.getSessionDeletePreview.mockResolvedValue({ ok: true, draftCount: 0, draftTitles: [] });
  apiMocks.deleteAgentSession.mockImplementation(async (id: string) => ({
    ok: true as const,
    deleted: [id],
  }));
  apiMocks.listAgentSessions.mockResolvedValue([]);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  (window as any).closureDesktop = {
    agent: {
      abortAgentRun: apiMocks.abortAgentRun,
      getSessionDeletePreview: apiMocks.getSessionDeletePreview,
      deleteAgentSession: apiMocks.deleteAgentSession,
    },
  };
  useAppStore.setState(
    {
      ...initialAppState,
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p-w11',
        name: 'W11',
        path: 'C:/tmp/w11-proj',
        type: 'novel',
      } as any,
      agentSessionId: 'sess-w11',
      activeSessionRunning: false,
      agentRunStates: {},
      agentSessions: [],
      pendingQuestionsBySession: {},
      pendingDiffsBySession: {},
      diProposalsById: {},
      diRuns: [],
      toolPhase: undefined,
      sendAgentMessage: vi.fn(),
      truncateAgentMessages: vi.fn(),
    } as any,
    true,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Wave 11 Group 1: 冷启动 / 筹备态中性灰化（消除误导红框）', () => {
  it('isScopePendingUsage 与 getNarrativeReadTone 精准区分筹备态与真故障', () => {
    const coldStart = makeUsage({ gaps: ['read-context-cold-start-no-chapters'] });
    const scopePending = makeUsage({ gaps: ['read-context-scope-pending'] });
    const genericUnavailable = makeUsage({ gaps: ['read-context-unavailable'] });
    const sourceChanged = makeUsage({ gaps: ['read-context-source-changed'] });
    const retrievalDown = makeUsage({ gaps: ['retrieval-unavailable'] });
    const mixed = makeUsage({ gaps: ['read-context-scope-pending', 'retrieval-unavailable'] });

    expect(isScopePendingUsage(coldStart)).toBe(true);
    expect(getNarrativeReadTone(coldStart)).toBe('scope-pending');
    expect(isScopePendingUsage(scopePending)).toBe(true);
    expect(getNarrativeReadTone(scopePending)).toBe('scope-pending');

    expect(isScopePendingUsage(genericUnavailable)).toBe(false);
    expect(getNarrativeReadTone(genericUnavailable)).toBe('unavailable');
    expect(isScopePendingUsage(sourceChanged)).toBe(false);
    expect(getNarrativeReadTone(sourceChanged)).toBe('unavailable');
    expect(isScopePendingUsage(retrievalDown)).toBe(false);
    expect(getNarrativeReadTone(retrievalDown)).toBe('unavailable');
    expect(isScopePendingUsage(mixed)).toBe(false);
    expect(getNarrativeReadTone(mixed)).toBe('unavailable');
  });

  it('0 章节筹备态在 AgentToolCard、展开详情与轮次页脚均呈中性灰且隐藏噪声指标', () => {
    const coldUsage = makeUsage({ gaps: ['read-context-cold-start-no-chapters'] });
    const { container } = render(
      <AgentToolCard
        result={{
          toolName: 'recall_story',
          output: '已从项目参考资料命中 2 条结果。',
          metadata: { ok: false, mode: 'search', query: 'TFR', narrativeReadUsage: coldUsage },
        }}
      />,
    );

    expect(container.querySelector('.agent-tool-card--narrative-scope-pending')).not.toBeNull();
    expect(container.querySelector('.agent-tool-card--narrative-unavailable')).toBeNull();
    expect(container.querySelector('.agent-tool-card-status--unavailable')).toBeNull();
    expect(container.querySelector('.agent-tool-card-status')).toBeNull();
    expect(container.textContent).not.toContain('时点未核验');
    expect(container.textContent).not.toContain('无 SDK 交付记录');

    fireEvent.click(container.querySelector('.agent-tool-card-header') as HTMLElement);
    expect(container.querySelector('.agent-narrative-usage-detail--scope-pending')).not.toBeNull();
    expect(container.querySelector('.agent-narrative-usage-detail--unavailable')).toBeNull();
    expect(container.textContent).toContain('筹备态 · 无章节范围');
    expect(container.textContent).toContain('当前作品尚无章节，本次仅检索项目资料与设定。');
    expect(container.textContent).not.toContain('来源 未测定');
    expect(container.textContent).not.toContain('断言 未测定');
    expect(container.textContent).not.toContain('read-context-cold-start-no-chapters');
  });

  it('TurnTrace + 轮次页脚对筹备态呈中性灰且隐藏默认噪声卡，对真正 read-context-source-changed 保持告警提示', () => {
    const messages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '查背景资料' }),
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'c1',
            toolName: 'recall_story',
            output: '无章节范围',
            metadata: {
              ok: false,
              mode: 'search',
              query: 'TFR',
              narrativeReadUsage: makeUsage({ gaps: ['read-context-cold-start-no-chapters'] }),
            },
          },
        ],
      }),
      msg({ id: 'a1', role: 'assistant', content: '已整理项目资料。', settledHistory: true }),
    ];

    const { container, rerender } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    expect(container.querySelector('.agent-trace-step--warning')).toBeNull();
    // Wave 15 declutter: cold-start scope-pending is expected prep state and does not show a warning strip in chat stream.
    expect(container.querySelector('[data-testid="agent-narrative-turn-summary"]')).toBeNull();

    const sourceChangedMsgs: AgentMessage[] = [
      msg({ id: 'u2', role: 'user', content: '查变更后的章' }),
      msg({
        id: 't2',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'c2',
            toolName: 'query_story',
            output: '阅读范围依据已变化',
            metadata: {
              ok: false,
              narrativeReadUsage: makeUsage({ gaps: ['read-context-source-changed'] }),
            },
          },
        ],
      }),
      msg({ id: 'a2', role: 'assistant', content: '需要重新确认阅读范围。', settledHistory: true }),
    ];
    rerender(<AgentMessages messages={sourceChangedMsgs} loading={false} error={null} />);
    expect(container.querySelector('.agent-tool-card--narrative-unavailable')).not.toBeNull();
    expect(container.querySelector('.agent-trace-step--warning')).not.toBeNull();
    const redSummary = container.querySelector('[data-testid="agent-narrative-turn-summary"]');
    expect(redSummary).not.toBeNull();
    expect(redSummary?.querySelector('.closure-inline-notice--warning')).not.toBeNull();
    expect(redSummary?.textContent).toContain('本轮叙事读取不可用');
  });
});

describe('Wave 11 Group 2: recall_story 及六大只读门面模式对象副标题', () => {
  const zhT = (key: string, vars?: Record<string, string | number>) =>
    translate('zh-CN', key, vars);
  const enT = (key: string, vars?: Record<string, string | number>) =>
    translate('en-US', key, vars);

  it('recall_story 不同 mode 产出区分清晰的本地化副标题（中/英）', () => {
    expect(toolSummary({ toolName: 'recall_story', metadata: { mode: 'materials' } }, zhT)).toBe(
      '参考资料目录',
    );
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: { mode: 'materials', materialPath: 'research/card-1.md' },
        },
        zhT,
      ),
    ).toBe('读取资料 · 推演专家卡');
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: { mode: 'materials', materialPath: 'research/时代背景设定.md' },
        },
        zhT,
      ),
    ).toBe('读取资料 · 时代背景设定.md');
    expect(
      toolSummary({ toolName: 'recall_story', metadata: { mode: 'search', query: 'TFR' } }, zhT),
    ).toBe('检索 “TFR”');
    expect(
      toolSummary(
        {
          toolName: 'recall_story',
          metadata: { mode: 'search', query: 'TFR', supplementalMaterialHitCount: 3 },
        },
        zhT,
      ),
    ).toBe('检索 “TFR” · 3 项');

    expect(toolSummary({ toolName: 'recall_story', metadata: { mode: 'materials' } }, enT)).toBe(
      'Reference catalog',
    );
    expect(
      toolSummary({ toolName: 'recall_story', metadata: { mode: 'search', query: 'TFR' } }, enT),
    ).toBe('Search "TFR"');
  });

  it('其余五大统一只读门面均映射对应模式与对象摘要', () => {
    expect(toolSummary({ toolName: 'inspect_plot', metadata: { mode: 'outline' } }, zhT)).toBe(
      '大纲总览',
    );
    expect(
      toolSummary(
        { toolName: 'inspect_world', metadata: { mode: 'cognition', subjectId: 'char-lin' } },
        zhT,
      ),
    ).toBe('角色认知边界 · char-lin');
    expect(
      toolSummary(
        { toolName: 'read_chapters', metadata: { mode: 'full_text', chapterId: 'ch-003' } },
        zhT,
      ),
    ).toBe('章节正文 · ch-003');
    expect(toolSummary({ toolName: 'inspect_atlas', metadata: { mode: 'route' } }, zhT)).toBe(
      '路线测算',
    );
    expect(
      toolSummary(
        { toolName: 'search_craft', metadata: { mode: 'read', slug: 'deai-workshop' } },
        zhT,
      ),
    ).toBe('读取手艺指南 · deai-workshop');
  });
});

describe('Wave 11 Group 3: TurnTrace 不误标已完成工具为进行中 & metadata.ok === false 呈 warning', () => {
  it('已落地的 tool-result 不被标为 running/进行中；未落地 tool-call 显示 running/进行中', () => {
    const settledMsg = msg({
      id: 't-di',
      role: 'tool',
      toolResults: [
        {
          toolCallId: 'tc-di',
          toolName: 'deep_inquiry_read',
          output: '当前阅读范围不可用',
          metadata: { ok: false, reason: 'read-context-unavailable:ancestor-unavailable' },
        },
      ],
    });

    const { container } = render(
      <AssistantTurnTrace
        steps={[
          {
            type: 'tool-result',
            key: 'r-1',
            message: settledMsg,
            result: settledMsg.toolResults![0]!,
          },
        ]}
        allMessages={[settledMsg]}
        lastMessage={settledMsg}
        agentLoading={true}
        showStreamTailToolRunActive={true}
      />,
    );

    const stepEl = container.querySelector('.agent-trace-step');
    expect(stepEl?.classList.contains('agent-trace-step--running')).toBe(false);
    expect(stepEl?.classList.contains('agent-trace-step--warning')).toBe(true);
    expect(stepEl?.textContent).not.toContain('进行中');

    // Wave 15: 组头以 StatusIndicator(running) + ShinyText 承接活跃工具轮，去冗余「进行中」胶囊
    const header = container.querySelector('.agent-trace-summary-header');
    expect(header?.querySelector('.closure-status-indicator--running')).not.toBeNull();
    expect(header?.textContent).toContain('正在思考与执行');

    cleanup();

    // 未落地的 tool-call 显示 running 态与组头活跃状态指示
    const callMsg = msg({
      id: 'a-call',
      role: 'assistant',
      toolCalls: [{ id: 'tc-live', name: 'recall_story', arguments: '{}' }],
    });
    const liveRender = render(
      <AssistantTurnTrace
        steps={[
          { type: 'tool-call', key: 'call-1', message: callMsg, call: callMsg.toolCalls![0]! },
        ]}
        allMessages={[callMsg]}
        lastMessage={callMsg}
        agentLoading={true}
        showStreamTailToolRunActive={false}
      />,
    );
    const liveStep = liveRender.container.querySelector('.agent-trace-step');
    expect(liveStep?.classList.contains('agent-trace-step--running')).toBe(true);
    expect(liveStep?.querySelector('.closure-status-indicator--running')).not.toBeNull();
  });

  it('无 narrativeReadUsage 且 metadata.ok === false 的工具卡显示 warning 而非绿色 check_circle', () => {
    const { container } = render(
      <AgentToolCard
        result={{
          toolName: 'deep_inquiry_read',
          output: '当前阅读范围不可用。',
          metadata: { ok: false, reason: 'read-context-unavailable:ancestor-unavailable' },
        }}
      />,
    );
    expect(container.querySelector('.agent-tool-card--warning')).not.toBeNull();
    expect(container.querySelector('.agent-tool-card-status--warn')).not.toBeNull();
  });
});

describe('Wave 11 Group 4: 升舱卡片去重上限 + 流式 UI 收敛 + text delta 清除 toolPhaseHint', () => {
  it('extractDeepInquiryProposals 支持负向前瞻、大小写不敏感、json 围栏剥离，并去重限流至最多 1 张卡', () => {
    const p1 = makeProposal({ proposalId: 'p-1', title: '考据方案一' });
    const p2 = makeProposal({ proposalId: 'p-2', title: '考据方案二', rootQuestion: '第二问' });
    const raw = [
      '前文提到 <DEEP_INQUIRY_PROPOSAL> 概念但不闭合。',
      '正文段落 A。',
      `<deep_inquiry_proposal>\n\`\`\`json\n${JSON.stringify(p1)}\n\`\`\`\n</deep_inquiry_proposal>`,
      '正文段落 B。',
      `<DEEP_INQUIRY_PROPOSAL>${JSON.stringify(p2)}</DEEP_INQUIRY_PROPOSAL>`,
    ].join('\n');

    const extracted = extractDeepInquiryProposals(raw);
    expect(extracted.cleanText).toContain('正文段落 A。');
    expect(extracted.cleanText).toContain('正文段落 B。');
    expect(extracted.cleanText).not.toContain('考据方案一');
    expect(extracted.cleanText).not.toContain('考据方案二');
    expect(extracted.proposals).toHaveLength(1);
    expect(extracted.proposals[0]?.proposalId).toBe('p-2');
  });

  it('同一逻辑用户轮内跨多条助手消息均含提议卡时仅保留最新一条渲染', () => {
    const p1 = makeProposal({ proposalId: 'p-old', title: '旧版考据' });
    const p2 = makeProposal({ proposalId: 'p-new', title: '新版考据', rootQuestion: '新问题' });
    const messages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '帮我规划考据' }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: `第一段回复。\n<DEEP_INQUIRY_PROPOSAL>${JSON.stringify(p1)}</DEEP_INQUIRY_PROPOSAL>`,
        settledHistory: true,
      }),
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'tc1',
            toolName: 'recall_story',
            output: 'ok',
            metadata: { mode: 'materials' },
          },
        ],
      }),
      msg({
        id: 'a2',
        role: 'assistant',
        content: `第二段回复。\n<DEEP_INQUIRY_PROPOSAL>${JSON.stringify(p2)}</DEEP_INQUIRY_PROPOSAL>`,
        settledHistory: true,
      }),
    ];

    render(<AgentMessages messages={messages} loading={false} error={null} />);
    const cards = screen.getAllByTestId('di-proposal-card');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.getAttribute('data-proposal-id')).toBe('p-new');
  });

  it('isStreaming === true 时延后展示复制按钮、终局阅读页脚与升舱卡，并抑制正文下方 toolPhaseHint', () => {
    const proposal = makeProposal({ proposalId: 'p-stream' });
    useAppStore.setState({
      activeSessionRunning: true,
      toolPhase: { sid: 'sess-w11', count: 17, firstAt: 1700000000000, lastAt: 1700000320000 },
    } as any);

    const streamingMessages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '开始分析' }),
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'tc1',
            toolName: 'recall_story',
            output: '命中资料',
            metadata: {
              ok: false,
              mode: 'search',
              query: 'TFR',
              narrativeReadUsage: makeUsage({ gaps: ['read-context-source-changed'] }),
            },
          },
        ],
      }),
      msg({
        id: 'a1',
        role: 'assistant',
        streaming: true,
        content: `正在输出分析正文。\n<DEEP_INQUIRY_PROPOSAL>${JSON.stringify(proposal)}</DEEP_INQUIRY_PROPOSAL>`,
      }),
    ];

    const { container, rerender } = render(
      <AgentMessages messages={streamingMessages} loading={true} error={null} />,
    );
    expect(container.querySelector('.agent-msg-assistant .agent-msg-copy')).toBeNull();
    expect(container.querySelector('[data-testid="agent-narrative-turn-summary"]')).toBeNull();
    expect(screen.queryByTestId('di-proposal-card')).toBeNull();
    expect(container.querySelector('.agent-tool-phase-hint')).toBeNull();

    // 收尾后终态交互壳完整出现
    useAppStore.setState({ activeSessionRunning: false, toolPhase: undefined } as any);
    const settledMessages = streamingMessages.map((m) =>
      m.id === 'a1' ? { ...m, streaming: false, settledHistory: true } : m,
    );
    rerender(<AgentMessages messages={settledMessages} loading={false} error={null} />);
    expect(container.querySelector('.agent-msg-assistant .agent-msg-copy')).not.toBeNull();
    expect(container.querySelector('[data-testid="agent-narrative-turn-summary"]')).not.toBeNull();
    expect(screen.getByTestId('di-proposal-card')).toBeTruthy();
  });

  it('handleAgentStreamEvent 在 channel === "text" 非空 delta 到达时清除当前会话的 toolPhase', () => {
    const store = create<AgentDispatchState>()(
      (set) =>
        ({
          currentProject: { path: 'C:/tmp/w11-proj' },
          agentSessionId: 'sess-a',
          agentMessages: [],
          agentRunStates: {},
          activeSessionRunning: true,
          agentLoading: true,
          agentError: null,
          agentSessions: [],
          toolPhase: { sid: 'sess-a', count: 17, firstAt: 1000, lastAt: 2000 },
          setAgentRunState: (sid, patch) =>
            set((s) => ({
              agentRunStates: {
                ...s.agentRunStates,
                [sid]: {
                  ...(s.agentRunStates[sid] ?? { sessionId: sid, phase: 'idle', updatedAt: 0 }),
                  ...patch,
                  sessionId: sid,
                  updatedAt: Date.now(),
                },
              },
            })),
        }) as any,
    );

    // reasoning / 空白 text delta 不清除 toolPhase
    handleAgentStreamEvent(store as any, {
      sessionId: 'sess-a',
      projectPath: 'C:/tmp/w11-proj',
      type: 'delta',
      data: { messageId: 'm1', channel: 'reasoning', delta: '思考中' },
    });
    expect(store.getState().toolPhase?.count).toBe(17);

    handleAgentStreamEvent(store as any, {
      sessionId: 'sess-a',
      projectPath: 'C:/tmp/w11-proj',
      type: 'delta',
      data: { messageId: 'm1', channel: 'text', delta: '   ' },
    });
    expect(store.getState().toolPhase?.count).toBe(17);

    // 非空 text delta 立即清除该会话 toolPhase
    handleAgentStreamEvent(store as any, {
      sessionId: 'sess-a',
      projectPath: 'C:/tmp/w11-proj',
      type: 'delta',
      data: { messageId: 'm1', channel: 'text', delta: '首段正文' },
    });
    expect(store.getState().toolPhase).toBeUndefined();
  });
});

describe('Wave 11 Group 5: 删会话草案勾选二次确认弹窗 + 深度创作删盘确认文案', () => {
  const PROJECT = 'C:/tmp/w11-proj';

  it('删会话弹窗展示临时工作台草案预览（最多 3 条 + 其余数量），默认勾选且支持勾选/取消透传 deleteDrafts', async () => {
    const leader = {
      id: 'leader-1',
      title: '主线讨论',
      projectPath: PROJECT,
      updatedAt: 1,
      messageCount: 5,
    };
    const child = {
      id: 'child-1',
      title: '子调研',
      projectPath: PROJECT,
      updatedAt: 2,
      messageCount: 1,
      sessionRole: 'child' as const,
      parentId: 'leader-1',
    };
    useAppStore.setState({ agentSessions: [leader, child] as any });
    apiMocks.listAgentSessions.mockResolvedValue([leader, child]);
    apiMocks.getSessionDeletePreview.mockResolvedValue({
      ok: true,
      draftCount: 4,
      draftTitles: [
        '草案一：世界观总纲',
        '草案二：阵营利益链',
        '草案三：开篇钩子',
        '草案四：隐藏伏笔',
      ],
    });

    render(<AgentHistory onClose={vi.fn()} />);

    const row = screen
      .getByRole('button', { name: /主线讨论/ })
      .closest('.agent-history-item') as HTMLElement;
    await userEvent.click(within(row).getByTitle('删除对话'));

    await waitFor(() => {
      expect(apiMocks.getSessionDeletePreview).toHaveBeenCalledWith('leader-1', PROJECT, {
        cascade: true,
      });
      expect(screen.getByTestId('delete-session-drafts-section')).toBeTruthy();
    });

    const draftsCheckbox = document.querySelector(
      '.delete-confirm-drafts input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(draftsCheckbox.checked).toBe(true);
    expect(screen.getByTestId('delete-session-drafts-section').textContent).toContain(
      '同时删除该会话名下的临时工作台草案（4 份）',
    );
    expect(screen.getByTestId('delete-session-drafts-section').textContent).toContain(
      '取消勾选则保留这些草案',
    );

    const listItems = within(screen.getByTestId('delete-session-drafts-list')).getAllByRole(
      'listitem',
    );
    expect(listItems).toHaveLength(4); // 前 3 条标题 + 「另有 1 份草案」
    expect(listItems[0]?.textContent).toBe('草案一：世界观总纲');
    expect(listItems[2]?.textContent).toBe('草案三：开篇钩子');
    expect(listItems[3]?.textContent).toContain('另有 1 份草案');

    // 取消勾选草案复选框并确认 → 透传 deleteDrafts: false
    await userEvent.click(draftsCheckbox);
    expect(draftsCheckbox.checked).toBe(false);

    const dialog = screen.getByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    await waitFor(() => {
      expect(apiMocks.deleteAgentSession).toHaveBeenCalledWith('leader-1', PROJECT, {
        cascade: true,
        deleteDrafts: false,
      });
    });

    // 再次打开并保持默认勾选确认 → 透传 deleteDrafts: true
    apiMocks.deleteAgentSession.mockClear();
    useAppStore.setState({ agentSessions: [leader] as any });
    apiMocks.listAgentSessions.mockResolvedValue([leader]);
    apiMocks.getSessionDeletePreview.mockResolvedValue({
      ok: true,
      draftCount: 2,
      draftTitles: ['保留草案 A', '保留草案 B'],
    });
    const row2 = (await screen.findByRole('button', { name: /主线讨论/ })).closest(
      '.agent-history-item',
    ) as HTMLElement;
    await userEvent.click(within(row2).getByTitle('删除对话'));
    await waitFor(() => {
      expect(screen.getByTestId('delete-session-drafts-section')).toBeTruthy();
    });
    const dialog2 = screen.getByRole('alertdialog');
    await userEvent.click(within(dialog2).getByRole('button', { name: '删除' }));
    await waitFor(() => {
      expect(apiMocks.deleteAgentSession).toHaveBeenCalledWith('leader-1', PROJECT, {
        deleteDrafts: true,
      });
    });
  });

  it('深度创作删除确认弹窗明确告知过程文档移入回收站且不影响已采纳作品设定', async () => {
    const run: DeepInquiryRunSummary = {
      runId: 'inq-copy-1',
      projectPath: PROJECT,
      slug: 'copy-test',
      mode: 'research',
      title: '北境世界观推演',
      rootQuestion: '梳理北境气候与补给线',
      genrePreset: 'worldbuilding-progressive',
      scalePreset: 'standard',
      status: 'completed',
      currentPhase: 'synthesize',
      dualLoopRound: 1,
      activeSistersCount: 3,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 1000,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath: 'research/copy-test',
      createdAtMs: 1700000000000,
      updatedAtMs: 1700000001000,
    };

    render(
      <DeepInquiryRunListCard
        run={run}
        onOpen={vi.fn()}
        onArchive={vi.fn().mockResolvedValue(null)}
        onUnarchive={vi.fn().mockResolvedValue(null)}
        onDelete={vi.fn().mockResolvedValue({ ok: true, runId: run.runId })}
      />,
    );

    fireEvent.click(screen.getByTestId('di-run-delete-inq-copy-1'));
    const dialog = await screen.findByTestId('di-delete-dialog-inq-copy-1');
    expect(dialog.textContent).toContain('移入系统回收站');
    expect(dialog.textContent).toContain('不会影响已采纳到作品设定的内容');
  });
});
