// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../src/shared/store/appStore';
import { __clearAgentEventTracks, handleAgentStreamEvent } from '../src/shared/store/agentEvents';
import { __clearAgentStreamBuffers } from '../src/shared/store/agentStreamBuffer';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { CouncilStatusBanner } from '../src/features/agent-panel/CouncilStatusBanner';
import { ComposerAttachmentChips } from '../src/features/agent-panel/composer/ComposerAttachmentChips';
import { DeepInquiryProposalCard } from '../src/features/agent-panel/DeepInquiryProposalCard';
import { translate } from '../src/shared/i18n/useI18n';
import {
  renderAgentErrorMessage,
  renderNativeOutcomeErrorMessage,
} from '../src/shared/utils/agentErrorDisplay';

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1000, ...partial };
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  cleanup();
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      projectId: 'p1',
      name: 'Test Novel',
      path: 'C:/tmp/w15-chat-unify',
      type: 'novel',
    },
    agentSessionId: 'sess-w15',
    activeSessionRunning: false,
    agentLoading: false,
    agentError: null,
    agentMessages: [],
    agentSessions: [],
    agentRunStates: {},
    agentViewReadonly: false,
    agentPendingDiffs: [],
    agentPendingConfirmations: [],
    agentPendingQuestions: [],
    pendingQuestionsBySession: {},
    globalLeaderPersona: undefined,
    projectLeaderPersonaByPath: {},
    councilModeEnabled: false,
    councilSeats: [],
    diProposalsById: {},
    diRuns: [],
  } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Wave 15 Stage 2: Unified thinking state machine, TurnTrace SafeDelete fix, and error dedup', () => {
  it('progresses cleanly across Stage 1 (in-place thinking row) -> Stage 2 (running TurnTrace) -> Stage 3 (settled TurnTrace) with zero duplicate placeholders', () => {
    useAppStore.setState({ activeSessionRunning: true } as never);
    const stage1Msgs: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '帮我分析第三章节奏' }),
    ];
    const { container, rerender } = render(
      <AgentMessages messages={stage1Msgs} loading={true} error={null} />,
    );
    const stage1Row = container.querySelector('.agent-turn-thinking-row');
    expect(stage1Row).not.toBeNull();
    expect(stage1Row?.querySelector('.closure-status-indicator--running')).not.toBeNull();
    expect(stage1Row?.querySelector('.closure-agent-avatar')).toBeNull();
    expect(container.querySelectorAll('.agent-message-loading')).toHaveLength(0);

    // Stage 2: tool step exists, prose not streaming yet (includes post-tool LLM gap)
    const stage2Msgs: AgentMessage[] = [
      ...stage1Msgs,
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [{ toolCallId: 'tc1', toolName: 'read_chapter', output: '第一章正文…' }],
      }),
    ];
    rerender(<AgentMessages messages={stage2Msgs} loading={true} error={null} />);
    expect(container.querySelector('.agent-turn-thinking-row')).toBeNull();
    const traceHeader = container.querySelector('.agent-trace-summary-header');
    expect(traceHeader).not.toBeNull();
    expect(traceHeader?.querySelector('.closure-status-indicator--running')).not.toBeNull();
    expect(traceHeader?.textContent).toContain('正在思考与执行');

    // Stage 3: prose settled and session no longer running
    useAppStore.setState({ activeSessionRunning: false } as never);
    const stage3Msgs: AgentMessage[] = [
      ...stage2Msgs,
      msg({ id: 'a1', role: 'assistant', content: '第三章整体节奏紧凑。', settledHistory: true }),
    ];
    rerender(<AgentMessages messages={stage3Msgs} loading={false} error={null} />);
    expect(container.querySelector('.agent-turn-thinking-row')).toBeNull();
    expect(
      container.querySelector('.agent-trace-summary-header .closure-status-indicator--running'),
    ).toBeNull();
    expect(container.querySelector('.agent-trace-summary-header')?.textContent).toContain(
      '思考与执行',
    );
  });

  it('renders Leader SafeDeleteProposalCard standalone inside TurnTrace so it is never swallowed into collapsed rows', () => {
    const messages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '删掉废弃的第九章' }),
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [
          { toolCallId: 'tc-read', toolName: 'read_chapter', output: '内容' },
          {
            toolCallId: 'tc-del',
            toolName: 'propose_safe_delete',
            output: 'Safe delete proposal ready',
            metadata: {
              proposalType: 'safe_delete_proposal',
              proposalId: 'prop-w15-1',
              ok: true,
              target: { kind: 'chapter', id: 'ch-9', label: '第九章' },
              reason: '作者要求清理废弃章节',
              report: {
                target: { kind: 'chapter', id: 'ch-9', label: '第九章' },
                autoCleanableRefs: [],
                reassignableRefs: [],
                hardNarrativeConflicts: [],
                blockedByLocks: [],
                requiresManualReview: false,
              },
            },
          },
        ],
      }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: '已生成安全删除确认提案。',
        settledHistory: true,
      }),
    ];

    const { container } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    // Standalone SafeDeleteProposalCard is rendered outside the collapsed .agent-collapse-host!
    const card = container.querySelector(
      '[data-testid="safe-delete-proposal-card-safe_delete_proposal"]',
    );
    expect(card).not.toBeNull();
    expect(card?.closest('.agent-collapse-host')).toBeNull();
    expect(card?.closest('.is-standalone')).not.toBeNull();
    expect(card?.textContent).toContain('第九章');
  });

  it('keeps in-place thinking row visible while turnActive when turn only contains standalone steps', () => {
    useAppStore.setState({ activeSessionRunning: true } as never);
    const messages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '删掉废弃章节' }),
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [
          {
            toolCallId: 'tc-del',
            toolName: 'propose_safe_delete',
            output: 'Safe delete proposal ready',
            metadata: {
              proposalType: 'safe_delete_proposal',
              proposalId: 'prop-standalone-active',
              ok: true,
              target: { kind: 'chapter', id: 'ch-10', label: '第十章' },
              report: {
                target: { kind: 'chapter', id: 'ch-10', label: '第十章' },
                autoCleanableRefs: [],
                reassignableRefs: [],
                hardNarrativeConflicts: [],
                blockedByLocks: [],
                requiresManualReview: false,
              },
            },
          },
        ],
      }),
    ];
    const { container } = render(<AgentMessages messages={messages} loading={true} error={null} />);
    expect(
      container.querySelector('[data-testid="safe-delete-proposal-card-safe_delete_proposal"]'),
    ).not.toBeNull();
    const thinkingRow = container.querySelector('.agent-turn-thinking-row');
    expect(thinkingRow).not.toBeNull();
    expect(thinkingRow?.querySelector('.closure-status-indicator--running')).not.toBeNull();
  });

  it('deduplicates trailing assistant nativeOutcome banner when session-tail error AlertBanner is already rendered', () => {
    const messages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '继续写下一章' }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: '写到一半中断了。',
        nativeOutcome: { status: 'error', errorMessage: 'upstream timeout' },
      }),
    ];
    const { container, rerender } = render(
      <AgentMessages messages={messages} loading={false} error="网络连接超时" />,
    );
    // Only the session-tail error AlertBanner renders; duplicate nativeOutcome banner is suppressed
    expect(container.querySelectorAll('.agent-message-error')).toHaveLength(1);
    expect(container.querySelectorAll('.agent-message-native-outcome')).toHaveLength(0);
    expect(container.querySelector('.agent-message-error')?.textContent).toContain('网络连接超时');

    // When session error is cleared, nativeOutcome AlertBanner is visible & localized on the assistant message
    rerender(<AgentMessages messages={messages} loading={false} error={null} />);
    expect(container.querySelectorAll('.agent-message-error')).toHaveLength(0);
    expect(container.querySelectorAll('.agent-message-native-outcome')).toHaveLength(1);
    expect(container.querySelector('.agent-message-native-outcome')?.textContent).toContain('超时');
  });
});

describe('Wave 15 Stage 2: Dual-name Leader persona wiring, auto-hydration, and idle enhanced declutter', () => {
  it('interpolates dual-name persona display label into AgentWelcome and CouncilStatusBanner', () => {
    useAppStore.setState({
      globalLeaderPersona: {
        enabled: true,
        presetId: 'custom',
        customName: '星尘',
        customPrompt: '',
      },
      agentCreationMode: true,
      modelConfig: { keys: [], pools: {} },
      loadModelConfig: vi.fn(async () => {}),
    } as never);

    const welcomeRender = render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(welcomeRender.container.textContent).toContain('你好，我是可露希尔 · 星尘');
    welcomeRender.unmount();

    const bannerRender = render(<CouncilStatusBanner />);
    const expandBtn = bannerRender.getByRole('button', { name: /展开阵容/ });
    fireEvent.click(expandBtn);
    expect(bannerRender.container.textContent).toContain('可露希尔 · 星尘');
    bannerRender.unmount();
  });

  it('hydrates Leader persona in AgentPanel, displays dual-name with title tooltip, shows unconfigured warning, and hides idle standby enhanced pill once configured', async () => {
    const loadSpy = vi.fn(async () => {});
    useAppStore.setState({
      globalLeaderPersona: {
        enabled: true,
        presetId: 'custom',
        customName: '阿米娅',
        customPrompt: '',
      },
      loadLeaderPersonaSettings: loadSpy,
      modelConfig: { keys: [], pools: {} },
    } as never);

    const { container, rerender } = render(<AgentPanel />);
    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledWith('C:/tmp/w15-chat-unify');
    });

    const titleEl = container.querySelector('.agent-panel-title') as HTMLElement | null;
    expect(titleEl).not.toBeNull();
    expect(titleEl?.textContent).toBe('可露希尔 · 阿米娅');
    expect(titleEl?.getAttribute('title')).toBe('可露希尔 · 阿米娅');

    // Single-slot status architecture: AgentPanel header no longer mounts standalone enhanced-mode-capsule
    expect(container.querySelector('.enhanced-mode-capsule')).toBeNull();

    // Once a model is configured and enhanced runtime is idle standby, the capsule is hidden
    useAppStore.setState({
      modelConfig: {
        keys: [
          {
            id: 'k1',
            provider: 'openai',
            label: 'OpenAI',
            models: [{ id: 'gpt-5', name: 'GPT-5', enabled: true, capability: 'chat' }],
          },
        ],
        pools: {},
      },
    } as never);
    rerender(<AgentPanel />);
    expect(container.querySelector('.enhanced-mode-capsule')).toBeNull();
  });
});

describe('Wave 15 Stage 2: Feedback FieldError on ComposerAttachmentChips and DeepInquiryProposalCard', () => {
  it('surfaces attachment upload errors visibly via FieldError instead of hover-only title', () => {
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    render(
      <ComposerAttachmentChips
        pendingAttachments={[]}
        attachmentUploadStates={{
          u1: { variant: 'image', state: 'error', label: 'big-cover.png', errorKind: 'too-large' },
          u2: { variant: 'file', state: 'error', label: 'scan.pdf', errorKind: 'scanned' },
        }}
        onRemoveAttachment={vi.fn()}
        onRemoveUpload={vi.fn()}
        t={t}
      />,
    );

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]?.classList.contains('closure-field-error')).toBe(true);
    expect(alerts[0]?.textContent).toContain('big-cover.png');
    expect(alerts[1]?.textContent).toContain('scan.pdf');
  });

  it('renders DeepInquiryProposalCard error via FieldError and dismissed state as quiet borderless row', () => {
    const proposal = {
      proposalId: 'di-prop-1',
      title: '世界观底层法则推演',
      rootQuestion: '如何避免后期战力体系崩溃？',
      reasonSummary: '当前力量体系存在多条未收口边界。',
      scenarioId: 'worldbuilding' as const,
      genrePreset: 'fantasy' as const,
      suggestedSisters: 3,
      estimatedMinutes: 8,
    };

    useAppStore.setState({
      diProposalsById: {
        'di-prop-1': { status: 'idle', error: '创建推演失败，请重试' },
      },
    } as never);
    const { container, rerender } = render(<DeepInquiryProposalCard proposal={proposal} />);
    const errEl = container.querySelector('.closure-field-error');
    expect(errEl).not.toBeNull();
    expect(errEl?.getAttribute('role')).toBe('alert');
    expect(errEl?.textContent).toContain('创建推演失败，请重试');

    useAppStore.setState({
      diProposalsById: {
        'di-prop-1': { status: 'dismissed' },
      },
    } as never);
    rerender(<DeepInquiryProposalCard proposal={proposal} />);
    expect(container.querySelector('.di-upgrade-proposal-card--dismissed')).not.toBeNull();
  });
});

describe('Leader background wakeup thinking ring, settled prose handoff, ask_author guard, and streaming proposal tags', () => {
  beforeEach(() => {
    __clearAgentEventTracks();
    __clearAgentStreamBuffers();
    useAppStore.setState({
      chainRunBySession: {},
      chainRunAnchorByProject: {},
      runOutcomeBySession: {},
    } as never);
  });

  it('lights up activeSessionRunning and TurnTrace thinking ring immediately when a background wakeup delivers run-started or reasoning delta', () => {
    const projectPath = 'C:/tmp/w15-chat-unify';
    handleAgentStreamEvent(useAppStore, {
      type: 'run-started',
      data: { kind: 'bg_completed_event' },
      sessionId: 'sess-w15',
      projectPath,
    });
    expect(useAppStore.getState().activeSessionRunning).toBe(true);

    // Even before parent passes loading={true}, AgentMessages derives sessionActive and lights TurnTrace.
    handleAgentStreamEvent(useAppStore, {
      type: 'delta',
      data: { messageId: 'a-wake-r1', channel: 'reasoning', delta: '正在整理深度研究分支结论…' },
      sessionId: 'sess-w15',
      projectPath,
    });
    const messages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '启动深度推演' }),
      msg({
        id: 'a-wake-r1',
        role: 'assistant',
        content: '',
        reasoning: '正在整理深度研究分支结论…',
        streaming: true,
      }),
    ];
    const { container } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    const traceHeader = container.querySelector('.agent-trace-summary-header');
    expect(traceHeader).not.toBeNull();
    expect(traceHeader?.querySelector('.closure-status-indicator--running')).not.toBeNull();
    expect(traceHeader?.textContent).toContain('正在思考与执行');
  });

  it('shows a bottom pending thinking row instead of reopening an earlier settled-prose turn on background wakeup run-started', () => {
    const projectPath = 'C:/tmp/w15-chat-unify';
    const settledMessages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '开启深度推演' }),
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [{ toolCallId: 'tc1', toolName: 'deep_inquiry_create', output: 'started' }],
      }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: '深度推演已启动，有进展我会立即向你汇报。',
        settledHistory: true,
      }),
      msg({
        id: 'sys-bg-1',
        role: 'user',
        kind: 'bg_completed_event',
        content: '[后台任务完成事件 · 系统回注] 单分支待拍板',
      }),
    ];

    handleAgentStreamEvent(useAppStore, {
      type: 'run-started',
      data: { kind: 'bg_completed_event' },
      sessionId: 'sess-w15',
      projectPath,
    });
    expect(useAppStore.getState().activeSessionRunning).toBe(true);

    const { container, rerender } = render(
      <AgentMessages messages={settledMessages} loading={false} error={null} />,
    );
    const oldTraceHeaders = container.querySelectorAll('.agent-trace-summary-header');
    expect(oldTraceHeaders).toHaveLength(1);
    expect(oldTraceHeaders[0]?.querySelector('.closure-status-indicator--running')).toBeNull();
    expect(oldTraceHeaders[0]?.textContent).toContain('思考与执行');
    expect(oldTraceHeaders[0]?.textContent).not.toContain('正在思考与执行');

    const bottomThinkingRow = container.querySelector('.agent-turn-thinking-row');
    expect(bottomThinkingRow).not.toBeNull();
    expect(bottomThinkingRow?.querySelector('.closure-status-indicator--running')).not.toBeNull();

    // Once the woken turn emits its first streaming reasoning step, it opens a new TurnTrace cleanly.
    const nextMessages: AgentMessage[] = [
      ...settledMessages,
      msg({
        id: 'a2',
        role: 'assistant',
        content: '',
        reasoning: '比对分支核心分歧点',
        streaming: true,
      }),
    ];
    rerender(<AgentMessages messages={nextMessages} loading={false} error={null} />);
    expect(container.querySelector('.agent-turn-thinking-row')).toBeNull();
    const headers = container.querySelectorAll('.agent-trace-summary-header');
    expect(headers).toHaveLength(2);
    expect(headers[0]?.querySelector('.closure-status-indicator--running')).toBeNull();
    expect(headers[1]?.querySelector('.closure-status-indicator--running')).not.toBeNull();
    expect(headers[1]?.textContent).toContain('正在思考与执行');
  });

  it('does not show a running thinking ring while question_pending (ask_author) awaits author input', () => {
    useAppStore.setState({
      activeSessionRunning: false,
      agentRunStates: {
        'sess-w15': {
          sessionId: 'sess-w15',
          phase: 'running',
          projectPath: 'C:/tmp/w15-chat-unify',
          updatedAt: Date.now(),
        },
      },
      pendingQuestionsBySession: {
        'sess-w15': [
          {
            questionId: 'q-ask-1',
            question: '你更倾向哪一条剧情线？',
            createdAt: Date.now(),
          },
        ],
      },
    } as never);

    const messages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '帮我推进第二卷' }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: '',
        reasoning: '整理两条候选线后向作者确认',
        streaming: true,
        toolCalls: [{ id: 'ask-call-1', name: 'ask_author', input: {} }],
      }),
    ];
    const { container } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    expect(container.querySelector('.agent-turn-thinking-row')).toBeNull();
    expect(
      container.querySelector('.agent-trace-summary-header .closure-status-indicator--running'),
    ).toBeNull();
    expect(container.querySelector('.agent-trace-summary-text')?.textContent).toBe(
      '思考与执行 · 2 步',
    );
  });

  it('keeps the thinking ring active while streaming an unclosed DEEP_INQUIRY_PROPOSAL or protocol placeholder tag', () => {
    useAppStore.setState({ activeSessionRunning: true } as never);
    const messages: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '帮我规划深度研究方案' }),
      msg({
        id: 't1',
        role: 'tool',
        toolResults: [{ toolCallId: 'tc1', toolName: 'inspect_plot', output: 'ok' }],
      }),
      msg({
        id: 'a-stream',
        role: 'assistant',
        content: '<DEEP_INQUIRY_PROPOSAL>{"proposalId":"p-live","title":"势力格局推演',
        streaming: true,
      }),
    ];
    const { container, rerender } = render(
      <AgentMessages messages={messages} loading={true} error={null} />,
    );
    const traceHeader = container.querySelector('.agent-trace-summary-header');
    expect(traceHeader).not.toBeNull();
    expect(traceHeader?.querySelector('.closure-status-indicator--running')).not.toBeNull();
    expect(traceHeader?.textContent).toContain('正在思考与执行');

    // Once visible prose streams ahead of the tag, the running ring hands off cleanly.
    const withVisibleProse: AgentMessage[] = [
      messages[0]!,
      messages[1]!,
      msg({
        id: 'a-stream',
        role: 'assistant',
        content: '建议先展开一次结构化深度推演：\n<DEEP_INQUIRY_PROPOSAL>{"proposalId":"p-live"',
        streaming: true,
      }),
    ];
    rerender(<AgentMessages messages={withVisibleProse} loading={true} error={null} />);
    expect(
      container.querySelector('.agent-trace-summary-header .closure-status-indicator--running'),
    ).toBeNull();
  });

  it('does not show a fake Leader thinking ring during standalone chain-delta resume or readonly child session inspection', () => {
    const projectPath = 'C:/tmp/w15-chat-unify';
    const baseMsgs: AgentMessage[] = [
      msg({ id: 'u1', role: 'user', content: '继续写章链' }),
      msg({ id: 'a1', role: 'assistant', content: '已暂停，等待续跑。', settledHistory: true }),
    ];

    // 1. Standalone chain resume sets agentRunStates[sid].phase='running' while activeSessionRunning=false.
    handleAgentStreamEvent(useAppStore, {
      type: 'chain-delta',
      data: {
        nodeId: 'draft-writer-agent',
        role: 'draft-writer-agent',
        phase: 'writing',
        messageId: 'chain-m1',
        delta: '正文流式续写中…',
        seq: 0,
      },
      sessionId: 'sess-w15',
      projectPath,
    });
    expect(useAppStore.getState().activeSessionRunning).toBe(false);
    expect(useAppStore.getState().agentRunStates['sess-w15']?.phase).toBe('running');

    const { container, rerender } = render(
      <AgentMessages messages={baseMsgs} loading={false} error={null} />,
    );
    expect(container.querySelector('.agent-turn-thinking-row')).toBeNull();
    expect(
      container.querySelector('.agent-trace-summary-header .closure-status-indicator--running'),
    ).toBeNull();

    // 2. Readonly child session inspection with running child run state must not light a Leader ring.
    useAppStore.setState({
      agentViewReadonly: true,
      activeSessionRunning: false,
      chainRunBySession: {},
      agentRunStates: {
        'sess-w15': {
          sessionId: 'sess-w15',
          phase: 'running',
          sessionRole: 'child',
          projectPath,
          updatedAt: Date.now(),
        },
      },
    } as never);
    rerender(<AgentMessages messages={baseMsgs} loading={false} error={null} />);
    expect(container.querySelector('.agent-turn-thinking-row')).toBeNull();
    expect(
      container.querySelector('.agent-trace-summary-header .closure-status-indicator--running'),
    ).toBeNull();
  });

  it('localizes native dialogue turn aborted and internal ACP observation interrupts into friendly copy', () => {
    const tZh = (key: string) => translate('zh-CN', key);
    const tEn = (key: string) => translate('en-US', key);

    for (const raw of [
      'native dialogue turn aborted',
      'cli-observed-usage-regressed',
      'cli-acp-rebuild-after-native-commit',
    ]) {
      const zh = renderAgentErrorMessage(raw, tZh);
      expect(zh).toContain('异常中断');
      expect(zh).not.toContain(raw);
      expect(renderNativeOutcomeErrorMessage(raw, tZh)).toBe(zh);

      const en = renderAgentErrorMessage(raw, tEn);
      expect(en).toContain('interrupted unexpectedly');
      expect(en).not.toContain(raw);
    }

    for (const raw of [
      'native-manual-compaction-session-unavailable',
      'native-manual-compaction-source-stale',
      'manual-compaction-stopped',
      'manual-compaction-not-wired',
      'invalid-compaction-outcome',
      'native-compaction-failed:faulted',
    ]) {
      const zh = renderAgentErrorMessage(raw, tZh);
      expect(zh).not.toContain(raw);
      const en = renderAgentErrorMessage(raw, tEn);
      expect(en).not.toContain(raw);
    }

    expect(renderAgentErrorMessage('普通中文错误说明', tZh)).toBe('普通中文错误说明');
  });
});
