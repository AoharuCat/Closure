import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchTaskView } from '@closure/shared-contracts';
import type { AgentMessage, AgentSessionMeta } from '../src/shared/api/agent';

const mocks = vi.hoisted(() => ({
  readWorkbenchTaskView: vi.fn(),
  agent: {
    listAgentSessions:
      vi.fn<(path: string, options?: { includeAllRoles?: boolean }) => Promise<unknown>>(),
    getAgentSession: vi.fn<(id: string, path?: string) => Promise<unknown>>(),
    readAgentNativeHistory:
      vi.fn<(id: string, options: { limit: number; cursor?: string }) => Promise<unknown>>(),
  },
}));
vi.mock('../src/shared/api/workbench', () => ({
  readWorkbenchTaskView: mocks.readWorkbenchTaskView,
}));

import { ChildInspector } from '../src/features/agent-panel/ChildInspector';
import { WorkbenchTaskDetails } from '../src/features/agent-panel/WorkbenchTaskDetails';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { ChainRunMetaBar } from '../src/features/writing/ChainTimeline';
import { formatChainToolInputSummary } from '../src/features/writing/chainToolSummary';
import {
  canContinueChainFromCheckpoint,
  resolveChainElapsedEnd,
} from '../src/features/writing/chainOutcomeProjection';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import type { ChainRunState } from '../src/shared/store/chainStreamBuffer';

const PROJECT = '/regression-ui-fixture';
const PARENT = 'leader-regression';
const unknown = { status: 'unavailable' as const, reason: 'unavailable' };
const initialStore = useAppStore.getState();

function makeTaskView(over: Partial<WorkbenchTaskView> = {}): WorkbenchTaskView {
  const operation = { projectPath: PROJECT, sessionId: 'child-1', originalRequestId: 'req-1' };
  return {
    projectPath: PROJECT,
    workId: 'work-1',
    parentSessionId: PARENT,
    sessionId: 'child-1',
    conversationId: 'conv-child',
    operation,
    observedAtMs: 1,
    consistency: 'sequential-reads',
    selection: 'current',
    ancestry: [
      { sessionId: PARENT, conversationId: 'conv-parent' },
      { sessionId: 'child-1', conversationId: 'conv-child', parentSessionId: PARENT },
    ],
    goal: unknown,
    boundary: unknown,
    current: unknown,
    tasks: [],
    unavailableTaskIds: [],
    recovery: unknown,
    usage: unknown,
    ...over,
  };
}

function makeChainRun(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-reg',
    status: 'error',
    completedNodes: ['brief-compiler-node', 'draft-writer-agent', 'multi-review-agent'],
    completedNodeCount: 3,
    currentNodeId: 'revision-guard-agent',
    errorNodeId: 'revision-guard-agent',
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: 1000,
    ...over,
  };
}

function makeMessage(id: string, role: AgentMessage['role'], content: string): AgentMessage {
  return { id, role, content, createdAt: 1 };
}

beforeEach(() => {
  Object.defineProperty(window, 'closureDesktop', {
    value: { agent: mocks.agent },
    configurable: true,
    writable: true,
  });
  mocks.readWorkbenchTaskView.mockReset().mockResolvedValue({
    status: 'ok',
    view: makeTaskView(),
  });
  mocks.agent.listAgentSessions.mockReset().mockResolvedValue({
    sessions: [
      {
        id: 'child-1',
        title: 'New conversation',
        projectPath: PROJECT,
        createdAt: 1,
        updatedAt: 2,
        messageCount: 2,
        sessionRole: 'child',
        parentId: PARENT,
        agentName: 'researcher-agent',
        status: 'completed',
      } satisfies AgentSessionMeta,
    ],
  });
  mocks.agent.readAgentNativeHistory
    .mockReset()
    .mockResolvedValue({ status: 'error', error: 'unavailable' });
  mocks.agent.getAgentSession.mockReset().mockResolvedValue({
    id: 'child-1',
    status: 'completed',
    sessionRole: 'child',
    parentId: PARENT,
    messages: [],
  });
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
  });
  useAppStore.setState({ ...initialStore, currentProject: { path: PROJECT } } as Partial<
    typeof initialStore
  >);
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    agentSessionId: 'sess-reg',
    agentViewReadonly: false,
    activeSessionRunning: false,
    sessionSwitching: false,
    bgTasksByChildSession: {},
    chainTimelineBySession: {},
  } as Partial<typeof initialStore>);
});

afterEach(() => {
  cleanup();
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
  });
  useAppStore.setState(initialStore, true);
});

const inspectorNode = (selectedId: string | null) => (
  <ChildInspector
    projectPath={PROJECT}
    parentSessionId={PARENT}
    selectedId={selectedId}
    onSelect={vi.fn()}
    onClose={vi.fn()}
  />
);

describe('ChildInspector title localization and internal prompt folding', () => {
  it('replaces legacy New conversation title with localized role label in header and tree', async () => {
    const { rerender } = render(inspectorNode(null));
    await waitFor(() => expect(screen.getByRole('tree')).toBeInTheDocument());
    expect(screen.queryByText('New conversation')).not.toBeInTheDocument();

    rerender(inspectorNode('child-1'));
    await waitFor(() => expect(screen.queryByText('New conversation')).not.toBeInTheDocument());
    const heading = document.querySelector('.agent-child-inspector-shell h2, .closure-panel-title');
    expect(heading?.textContent).not.toBe('New conversation');
    expect(heading?.textContent?.trim().length).toBeGreaterThan(0);
  });

  it('collapses internal harness prompts by default and reveals them on toggle', async () => {
    const longPrompt =
      'You are the **Research Analyst** tasked with checking every continuity clue across chapters 1-7 before returning a structured note.';
    mocks.agent.getAgentSession.mockResolvedValue({
      id: 'child-1',
      status: 'completed',
      sessionRole: 'child',
      parentId: PARENT,
      messages: [makeMessage('m-1', 'user', longPrompt), makeMessage('m-2', 'user', '简短检查')],
    });
    render(inspectorNode('child-1'));
    const trigger = await screen.findByRole('button', { name: '原始任务输入' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(longPrompt)).not.toBeInTheDocument();
    expect(screen.getByText('简短检查')).toBeInTheDocument();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(longPrompt)).toBeInTheDocument();
  });

  it('collapses [执导输入] and long >180 char user inputs by default', async () => {
    const directed = '[执导输入] 请保持克制叙事';
    const longPlain = '长'.repeat(200);
    mocks.agent.getAgentSession.mockResolvedValue({
      id: 'child-1',
      status: 'completed',
      sessionRole: 'child',
      parentId: PARENT,
      messages: [makeMessage('m-dir', 'user', directed), makeMessage('m-long', 'user', longPlain)],
    });
    render(inspectorNode('child-1'));
    const triggers = await screen.findAllByRole('button', { name: '原始任务输入' });
    expect(triggers).toHaveLength(2);
    expect(screen.queryByText(directed)).not.toBeInTheDocument();
    expect(screen.queryByText(longPlain)).not.toBeInTheDocument();
  });
});

describe('WorkbenchTaskDetails terminal state fallback', () => {
  it('uses matching task terminalOutcome instead of unknown when current is unavailable', () => {
    const taskView = makeTaskView({
      tasks: [
        {
          taskId: 't-1',
          conversationId: 'conv-child',
          kind: 'pi.agent',
          nativeState: 'terminal',
          terminalOutcome: { status: 'completed' },
        },
      ],
    });
    render(
      <WorkbenchTaskDetails
        locale="zh-CN"
        view={taskView}
        loading={false}
        failed={false}
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /任务与执行 · 已完成/ })).toBeInTheDocument();
    expect(screen.queryByText(/状态未知/)).not.toBeInTheDocument();
  });

  it('falls back to selected fallbackStatus when tasks list has no matching status', () => {
    render(
      <WorkbenchTaskDetails
        locale="zh-CN"
        view={makeTaskView()}
        loading={false}
        failed={false}
        fallbackStatus="failed"
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /任务与执行 · 失败/ })).toBeInTheDocument();
    expect(screen.queryByText(/状态未知/)).not.toBeInTheDocument();
  });

  it('keeps history selection label unchanged', () => {
    render(
      <WorkbenchTaskDetails
        locale="zh-CN"
        view={makeTaskView({ selection: 'history' })}
        loading={false}
        failed={false}
        fallbackStatus="completed"
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /任务与执行 · 历史运行/ })).toBeInTheDocument();
  });
});

describe('ChainRunCard and ChainOutcome shared resumability guard', () => {
  it('hides continue button when error run lacks resumable=true even with completed steps', () => {
    const run = makeChainRun({ status: 'error', resumable: undefined });
    expect(canContinueChainFromCheckpoint({ run, terminalUnresumable: false })).toBe(false);
    const { container } = render(<ChainRunCard sessionId="sess-reg" run={run} />);
    expect(container.querySelector('.chain-run-card__continue-btn')).toBeNull();
  });

  it('hides continue button when run.errorMessage hits terminal unresumable pattern', () => {
    const run = makeChainRun({
      status: 'error',
      resumable: true,
      errorMessage: 'native-enhanced-chapter-original-mismatch',
    });
    const { container } = render(<ChainRunCard sessionId="sess-reg" run={run} />);
    expect(container.querySelector('.chain-run-card__continue-btn')).toBeNull();
  });

  it('hides continue button when resumeError hits terminal unresumable pattern', () => {
    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-reg': { code: 'error', message: 'native-chapter-checkpoint-terminal' },
      },
    });
    const run = makeChainRun({ status: 'error', resumable: true });
    const { container } = render(<ChainRunCard sessionId="sess-reg" run={run} />);
    expect(container.querySelector('.chain-run-card__continue-btn')).toBeNull();
    expect(container.querySelector('.chain-run-card-feedback')).not.toBeNull();
  });

  it('hides continue button when timeline error entry hits terminal unresumable pattern', () => {
    useAppStore.setState({
      chainTimelineBySession: {
        'sess-reg': {
          sessionId: 'sess-reg',
          entries: [
            {
              nodeId: 'revision-guard-agent',
              status: 'error',
              startedAt: 1,
              endedAt: 2,
              summary: { kind: 'line', line: 'chapter_chain_terminal_error: writer mismatch' },
            },
          ],
          errorMessage: undefined,
        },
      },
    } as Partial<typeof initialStore>);
    const run = makeChainRun({ status: 'error', resumable: true });
    const { container } = render(<ChainRunCard sessionId="sess-reg" run={run} />);
    expect(container.querySelector('.chain-run-card__continue-btn')).toBeNull();
  });

  it('keeps continue button when error run is explicitly resumable and non-terminal', () => {
    const run = makeChainRun({
      status: 'error',
      resumable: true,
      errorMessage: 'temporary network timeout',
    });
    const { container } = render(<ChainRunCard sessionId="sess-reg" run={run} />);
    expect(container.querySelector('.chain-run-card__continue-btn')).not.toBeNull();
  });
});

describe('Chain tool summary localization and paused elapsed timer freeze', () => {
  it('resolves agent.toolMode.* and aliases against real zh-CN agent.yaml locale dictionary without leaking English', async () => {
    await loadLocale('zh-CN');
    const t = (key: string) => translate('zh-CN', key);
    for (const [tool, mode, label] of [
      ['inspect_atlas', 'capabilities', '地图能力总览'],
      ['inspect_atlas', 'scene_readback', '场景空间布局'],
      ['inspect_plot', 'promise', '伏笔与承诺账本'],
      ['inspect_plot', 'arcs', '弧线节拍账本'],
      ['read_chapters', 'full text', '章节正文'],
      ['read_chapters', 'list', '章节目录'],
      ['read_chapters', 'summaries', '章节摘要'],
      ['recall_story', 'entries', '批量设定'],
      ['inspect_plot', 'bundle', '情节结构总览'],
      ['inspect_plot', 'decisions', '创作决策记录'],
      ['inspect_plot', 'episodes', '集大纲规划'],
    ] as const) {
      expect(formatChainToolInputSummary(tool, JSON.stringify({ mode }), t)).toBe(label);
    }
  });

  it('freezes ChainRunMetaBar elapsed time while paused even if run.updatedAt advances later', () => {
    const startedAt = 1_000_000;
    const pausedAt = startedAt + (17 * 60 + 32) * 1000;
    const timeline = {
      sessionId: 'sess-reg',
      entries: [
        {
          nodeId: 'brief-compiler-node',
          status: 'done' as const,
          at: startedAt,
          completedAt: startedAt + 60_000,
        },
        {
          nodeId: 'draft-writer-agent',
          status: 'running' as const,
          at: startedAt + 60_000,
          completedAt: pausedAt,
        },
      ],
      runEnded: false,
      updatedAt: pausedAt,
    };
    expect(
      resolveChainElapsedEnd('paused', pausedAt + 14 * 60_000, timeline, pausedAt + 20 * 60_000),
    ).toBe(pausedAt);
    const { container } = render(
      <ChainRunMetaBar
        run={makeChainRun({ status: 'paused', updatedAt: pausedAt + 14 * 60_000 })}
        timeline={timeline}
        chapterTitle={null}
        modelChip={null}
        now={pausedAt + 20 * 60_000}
      />,
    );
    expect(container.querySelector('.writing-runmeta-elapsed')?.textContent).toBe('⏱ 17:32');
  });

  it('BUG-P2-24b: paused ChainRunCard never renders errorNodeId as red error step dot', () => {
    const run = makeChainRun({
      status: 'paused',
      currentNodeId: 'brief-reviewer-node',
      errorNodeId: 'brief-reviewer-node',
      completedNodes: ['brief-compiler-node'],
    });
    const { container } = render(<ChainRunCard sessionId="sess-reg" run={run} />);
    expect(container.querySelector('.chain-run-card-step-dot--error')).toBeNull();
  });

  it('BUG-P2-24b/c, BUG-P1-30b, BUG-P2-24d: blocked node, watchdog feed, dismiss capsule, and council/tool formatting', async () => {
    const { create } = await import('zustand');
    const { applyChainNodeDone, CHAIN_RUN_SENTINEL_NODE_ID } = await import(
      '../src/shared/store/chainStreamBuffer'
    );
    const { beginSessionRunPhase, endSessionRunPhase, readSessionRunPhaseSnapshot } = await import(
      '../src/shared/store/agentRunPhaseTracker'
    );
    const { selectVisibleCapsuleInterruptedItems } = await import(
      '../src/features/agent-panel/workbenchTaskRetryHelper'
    );
    const { formatChildToolEntry } = await import('../src/features/agent-panel/childInspectorData');
    const chainStore = create<{
      chainRunBySession: Record<string, ChainRunState>;
      setAgentRunState: () => void;
    }>(() => ({ chainRunBySession: {}, setAgentRunState: () => {} }));
    beginSessionRunPhase('sess-reg-c', { now: 1_000, reset: true });
    try {
      applyChainNodeDone(chainStore, 'sess-reg-c', {
        nodeId: 'brief-compiler-node',
        status: 'done',
      });
      applyChainNodeDone(chainStore, 'sess-reg-c', {
        nodeId: 'brief-reviewer-node',
        status: 'blocked',
      });
      expect(chainStore.getState().chainRunBySession['sess-reg-c']?.errorNodeId).toBeNull();
      applyChainNodeDone(chainStore, 'sess-reg-c', {
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: 'paused',
      });
      applyChainNodeDone(chainStore, 'sess-reg-c', {
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: 'running',
        metadata: { completedNodes: ['brief-compiler-node', 'brief-reviewer-node'] },
      });
      expect(chainStore.getState().chainRunBySession['sess-reg-c']?.completedNodes).toEqual([
        'brief-compiler-node',
        'brief-reviewer-node',
      ]);
      expect(readSessionRunPhaseSnapshot('sess-reg-c').lastActivityAtMs).toBeGreaterThan(1_000);
    } finally {
      endSessionRunPhase('sess-reg-c');
    }

    expect(
      selectVisibleCapsuleInterruptedItems({
        projectPath: PROJECT,
        interruptedBannerDismissed: true,
        interruptedBannerDismissedByProject: { [PROJECT]: true },
        interruptedWorkItems: [{ id: 'chain:c-1', kind: 'chapter-chain', projectPath: PROJECT }],
      }),
    ).toEqual([]);

    const toolInfo = formatChildToolEntry(
      `inspect_world\n${JSON.stringify({ payload: 'x'.repeat(1500) })}`,
      (k) => translate('en-US', k),
    );
    expect(toolInfo.header).not.toBe('inspect_world');
    expect(toolInfo.isJson).toBe(true);
    expect(toolInfo.truncated).toBe(true);

    mocks.agent.listAgentSessions.mockResolvedValue({
      sessions: [
        {
          id: PARENT,
          projectPath: PROJECT,
          title: 'Leader',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
          sessionRole: 'primary',
        },
        {
          id: 'council-reg',
          projectPath: PROJECT,
          title: 'Review Task',
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
          sessionRole: 'child',
          parentId: PARENT,
          agentName: 'council-member-agent·gemini-4-neon-high·Lore Critic',
        },
      ],
    });
    render(inspectorNode(null));
    await waitFor(() => expect(screen.getByText('Lore Critic')).toBeInTheDocument());
    expect(screen.queryByText(/gemini-4-neon-high/)).not.toBeInTheDocument();
  });

  it('windows ChildInspector transcripts to 20 entries and lazily expands tool payloads', async () => {
    const longPayload = 'Z'.repeat(2000);
    const messages = Array.from({ length: 65 }, (_, idx) => ({
      id: `m-${idx}`,
      role: 'assistant',
      content: `Step ${idx} summary`,
      createdAt: idx,
      ...(idx === 64
        ? {
            toolResults: [
              { toolName: 'inspect_world', output: JSON.stringify({ data: longPayload }) },
            ],
          }
        : {}),
    }));
    mocks.agent.getAgentSession.mockResolvedValue({
      id: 'child-long',
      status: 'completed',
      sessionRole: 'child',
      parentId: PARENT,
      messages,
    });
    const view = render(inspectorNode('child-long'));
    await screen.findByText('Step 64 summary');
    expect(view.container.querySelectorAll('article')).toHaveLength(20);
    expect(view.container.querySelector('pre')).toBeNull();
    fireEvent.click(screen.getByTestId('child-inspector-show-earlier'));
    expect(view.container.querySelectorAll('article')).toHaveLength(40);
    fireEvent.click(view.container.querySelector('.closure-disclosure__trigger')!);
    expect(view.container.querySelector('pre')!.textContent!.length).toBeLessThan(1300);
    fireEvent.click(
      screen.getByRole('button', { name: translate('zh-CN', 'agent.batchReportExpandFull') }),
    );
    expect(view.container.querySelector('pre')!.textContent!).toContain(longPayload);
    view.unmount();

    const olderLabel = translate('zh-CN', 'agent.childOlderRecords');
    const mkNative = (n: number, pfx: string) =>
      Array.from({ length: n }, (_, i) => ({
        entryId: `${pfx}-${i}`,
        raw: { model: [{ role: 'assistant', content: [{ type: 'text', text: `${pfx} ${i}` }] }] },
      }));
    mocks.agent.getAgentSession.mockResolvedValue({
      id: 'child-paged',
      status: 'completed',
      sessionRole: 'child',
      parentId: PARENT,
      messages: [],
    });
    mocks.agent.readAgentNativeHistory
      .mockResolvedValueOnce({
        status: 'ok',
        sessionId: 'child-paged',
        conversationId: 'conv-paged',
        entries: mkNative(25, 'Page1'),
        nextCursor: 'cursor-older',
      })
      .mockResolvedValueOnce({
        status: 'ok',
        sessionId: 'child-paged',
        conversationId: 'conv-paged',
        entries: mkNative(22, 'Page0'),
      });
    const paged = render(inspectorNode('child-paged'));
    await screen.findByText('Page1 24');
    // Only local reveal button shows while hiddenRecordCount > 0 (never two adjacent older buttons).
    expect(screen.getAllByRole('button', { name: new RegExp(olderLabel) })).toHaveLength(1);
    expect(screen.getByTestId('child-inspector-show-earlier')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('child-inspector-show-earlier'));
    expect(paged.container.querySelectorAll('article')).toHaveLength(25);
    expect(screen.queryByTestId('child-inspector-show-earlier')).not.toBeInTheDocument();
    const diskBtn = screen.getByRole('button', { name: olderLabel });
    fireEvent.click(diskBtn);
    await screen.findByText('Page0 0');
    expect(paged.container.querySelectorAll('article')).toHaveLength(47);
    expect(screen.queryByRole('button', { name: new RegExp(olderLabel) })).not.toBeInTheDocument();
  });
});
