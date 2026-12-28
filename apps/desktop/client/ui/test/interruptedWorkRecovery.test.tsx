// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, fireEvent, waitFor, cleanup } from '@testing-library/react';
import type { StreamAgentMessageResult } from '@closure/shared-contracts';

vi.hoisted(
  () => ((window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {}),
);

import { useAppStore } from '../src/shared/store/appStore';
import { InterruptedWorkBanner } from '../src/features/agent-panel/InterruptedWorkBanner';
import {
  humanizeChainNodeId,
  formatInterruptedWorkDetail,
} from '../src/features/agent-panel/interruptedWorkFormat';
import { CHAIN_NODE_CATALOG } from '../src/features/writing/nodeCatalog';
import { translate } from '../src/shared/i18n/useI18n';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { WorkbenchTaskCapsule } from '../src/features/agent-panel/WorkbenchTaskCapsule';
import { ChildInspectHeader } from '../src/features/agent-panel/BgTaskBar';
import { handleAgentStreamEvent, __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import { toolPresentation } from '../src/features/agent-panel/toolMeta';
import { hasExplicitIconMapping } from '../src/features/agent-panel/fluentAgentIcons';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import enAgentRaw from '../src/shared/i18n/en-US/agent.yaml?raw';
import zhWorkbenchRaw from '../src/shared/i18n/zh-CN/workbench.yaml?raw';
import enWorkbenchRaw from '../src/shared/i18n/en-US/workbench.yaml?raw';
import zhWritingRaw from '../src/shared/i18n/zh-CN/writing.yaml?raw';
import enWritingRaw from '../src/shared/i18n/en-US/writing.yaml?raw';

const initialState = useAppStore.getState();

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v))
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    else keys.push(next);
  }
  return keys.sort();
}

function ReactiveAgentMessages() {
  const messages = useAppStore((s) => s.agentMessages);
  const error = useAppStore((s) => s.agentError);
  const loading = useAppStore((s) => s.activeSessionRunning);
  return <AgentMessages messages={messages} error={error} loading={loading} />;
}

describe('Phase 1 Interrupted Work Recovery & Resumability UI', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    __clearAgentEventTracks();
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {};
    useAppStore.setState(initialState, true);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        path: '/proj/novel',
        name: 'Novel',
        createdAt: '2026-11-11T00:00:00Z',
        updatedAt: '2026-11-11T00:00:00Z',
      } as never,
      agentSessionId: 'sid-main',
      agentSessionStatus: 'idle',
      agentError: null,
      activeSessionRunning: false,
      interruptedWorkItems: [],
      interruptedBannerDismissed: false,
      interruptedBannerDismissedByProject: {},
      recoveringInterruptedWork: false,
      recoveringItemIds: [],
      resumingBgTaskIds: [],
      interruptedRecoveryError: null,
      bgTasksByChildSession: {},
      runOutcomeBySession: {},
      chainRunBySession: {},
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('registers bg_task_resume in toolMeta and keeps zh-CN / en-US i18n keys 100% symmetric', () => {
    expect(toolPresentation('bg_task_resume')).toEqual({
      icon: 'published_with_changes',
      i18nKey: 'agent.tool.bg_task_resume',
    });
    expect(hasExplicitIconMapping('published_with_changes')).toBe(true);
    expect(hasExplicitIconMapping('play_arrow')).toBe(true);
    expect(flattenKeys(loadYamlDocument(zhAgentRaw) as Record<string, unknown>)).toEqual(
      flattenKeys(loadYamlDocument(enAgentRaw) as Record<string, unknown>),
    );
    expect(flattenKeys(loadYamlDocument(zhWorkbenchRaw) as Record<string, unknown>)).toEqual(
      flattenKeys(loadYamlDocument(enWorkbenchRaw) as Record<string, unknown>),
    );
    expect(flattenKeys(loadYamlDocument(zhWritingRaw) as Record<string, unknown>)).toEqual(
      flattenKeys(loadYamlDocument(enWritingRaw) as Record<string, unknown>),
    );
  });

  it('Touchpoint A: InterruptedWorkBanner hides when empty or user-stopped, renders abnormal interrupted items without nested <button>, and triggers batch recoverAll', async () => {
    // User-stopped ('aborted') session with empty interruptedWorkItems must NOT show banner
    useAppStore.setState({
      agentSessionStatus: 'aborted',
      runOutcomeBySession: { 'sid-main': 'aborted' },
      interruptedWorkItems: [],
    });
    const { container, rerender } = render(<InterruptedWorkBanner />);
    expect(container.querySelector('.interrupted-work-banner')).toBeNull();

    const recoverInterruptedWork = vi.fn().mockResolvedValue({
      ok: true,
      resumedIds: ['turn:sid-main', 'bg:task-1'],
      dismissedIds: [],
      failed: [],
    });
    ((window.closureDesktop as any).agent = {
      ...((window.closureDesktop as any).agent ?? {}),
      ...{ recoverInterruptedWork },
    }),
      window.closureDesktop;

    useAppStore.setState({
      interruptedWorkItems: [
        {
          id: 'turn:sid-main',
          kind: 'dialogue-turn',
          projectPath: '/proj/novel',
          sessionId: 'sid-main',
          title: '第三章细纲推演',
          updatedAt: Date.now() - 10_000,
          resumable: true,
        },
        {
          id: 'bg:task-1',
          kind: 'bg-task',
          projectPath: '/proj/novel',
          sessionId: 'child-1',
          title: '考据唐代坊市宵禁',
          detail: '研究员 · 第 3 步',
          updatedAt: Date.now() - 5_000,
          resumable: true,
        },
      ],
    });

    rerender(<InterruptedWorkBanner />);

    const banner = container.querySelector('.interrupted-work-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('检测到 2 项未完成工作因异常中断');

    // Expand details and verify zero nested <button> inside <button>
    const expandBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看明细'),
    );
    expect(expandBtn).toBeDefined();
    fireEvent.click(expandBtn!);

    const nestedButtons = container.querySelectorAll('button button');
    expect(nestedButtons.length).toBe(0);
    expect(container.querySelectorAll('.interrupted-work-banner__item').length).toBe(2);

    // Click batch recoverAll
    const recoverAllBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('一键复原继续跑'),
    );
    expect(recoverAllBtn).toBeDefined();
    fireEvent.click(recoverAllBtn!);

    await waitFor(() => {
      expect(recoverInterruptedWork).toHaveBeenCalledWith({
        projectPath: '/proj/novel',
        itemIds: ['turn:sid-main', 'bg:task-1'],
        action: 'resume',
      });
    });
    expect(useAppStore.getState().interruptedWorkItems).toHaveLength(0);
  });

  it('Touchpoint B1 & B2: distinguishes user-stopped muted line + composer Continue slot from abnormal interrupted dual-button MessageBar and preserves attachments', async () => {
    const streamAgentMessage = vi.fn(
      async (_input: unknown): Promise<StreamAgentMessageResult> => ({ status: 'completed' }),
    );
    ((window.closureDesktop as any).agent = {
      ...((window.closureDesktop as any).agent ?? {}),
      ...{ streamAgentMessage },
    }),
      ((window.closureDesktop as any).fs = {
        ...((window.closureDesktop as any).fs ?? {}),
        ...{ readFileBinary: vi.fn(async () => ({ base64: 'QUJD', mimeType: 'image/png' })) },
      }),
      window.closureDesktop;

    const imageRef = {
      type: 'image' as const,
      id: 'img-1',
      label: 'scene.png',
      path: 'inbox/images/scene.png',
      b64hash: 'a'.repeat(64),
    };

    // B1: User actively stopped ('aborted') -> quiet muted .agent-turn-stopped-line (no button)
    // + soft-tinted Continue button inside composer action slot
    useAppStore.setState({
      agentSessionId: 'sid-main',
      agentSessionStatus: 'aborted',
      runOutcomeBySession: { 'sid-main': 'aborted' },
      pendingAttachments: [],
      attachmentUploadStates: {},
      agentMessages: [
        {
          id: 'u-1',
          role: 'user',
          content: '帮我梳理第一章冲突',
          references: [imageRef],
          createdAt: 1000,
        },
        {
          id: 'a-1',
          role: 'assistant',
          content: '第一章的核心冲突在于……',
          kind: 'aborted_partial',
          createdAt: 2000,
        },
      ],
    });

    const { container, rerender } = render(
      <>
        <ReactiveAgentMessages />
        <AgentInput />
      </>,
    );
    const stoppedLine = container.querySelector('.agent-turn-stopped-line');
    expect(stoppedLine).not.toBeNull();
    expect(stoppedLine?.getAttribute('role')).toBe('note');
    expect(stoppedLine?.textContent).toContain('已停止生成');
    expect(stoppedLine?.querySelector('button')).toBeNull();
    expect(container.querySelector('.agent-turn-continue-bar')).toBeNull();
    expect(container.querySelector('.agent-message-error-continue')).toBeNull();

    const continueBtn = container.querySelector(
      '[data-testid="agent-composer-continue-btn"]',
    ) as HTMLButtonElement | null;
    expect(continueBtn).not.toBeNull();
    expect(continueBtn?.classList.contains('agent-input-btn--continue')).toBe(true);
    expect(continueBtn?.closest('.closure-agent-send-host')).not.toBeNull();
    expect(container.querySelector('.agent-input-btn--send')).toBeNull();

    // Blank Enter does not accidentally trigger resume
    const textarea = container.querySelector('.agent-input-textarea') as HTMLTextAreaElement;
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(streamAgentMessage).not.toHaveBeenCalled();

    // Typing text seamlessly switches back to Send button; clearing restores Continue
    fireEvent.change(textarea, { target: { value: '改一下节奏' } });
    expect(container.querySelector('[data-testid="agent-composer-continue-btn"]')).toBeNull();
    expect(container.querySelector('.agent-input-btn--send')).not.toBeNull();
    fireEvent.change(textarea, { target: { value: '' } });
    expect(container.querySelector('[data-testid="agent-composer-continue-btn"]')).not.toBeNull();

    // Adding a pending attachment switches back to Send button; clearing restores Continue
    act(() => {
      useAppStore.setState({
        pendingAttachments: [
          { type: 'file', path: 'notes.md', label: 'notes.md', content: 'draft' },
        ],
      });
    });
    expect(container.querySelector('[data-testid="agent-composer-continue-btn"]')).toBeNull();
    expect(container.querySelector('.agent-input-btn--send')).not.toBeNull();
    act(() => {
      useAppStore.setState({ pendingAttachments: [] });
    });

    const activeContinueBtn = container.querySelector(
      '[data-testid="agent-composer-continue-btn"]',
    ) as HTMLButtonElement;
    expect(activeContinueBtn).not.toBeNull();
    fireEvent.click(activeContinueBtn);

    await waitFor(() => {
      expect(streamAgentMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sid-main',
          content: '帮我梳理第一章冲突',
          attachments: [
            expect.objectContaining({
              type: 'image',
              path: 'inbox/images/scene.png',
              b64hash: 'a'.repeat(64),
            }),
          ],
          resumeTurn: { mode: 'continue', targetUserMessageId: 'u-1' },
        }),
      );
    });

    // B2: Abnormal interrupted ('interrupted') -> shows MessageBar with "从断点继续" (continue) and "重发本轮" (rerun)
    streamAgentMessage.mockClear();
    useAppStore.setState({
      activeSessionRunning: false,
      agentSessionStatus: 'interrupted',
      agentError: null,
      runOutcomeBySession: {},
    });

    rerender(
      <>
        <ReactiveAgentMessages />
        <AgentInput />
      </>,
    );

    expect(container.querySelector('.agent-turn-stopped-line')).toBeNull();
    expect(container.querySelector('[data-testid="agent-composer-continue-btn"]')).toBeNull();
    expect(container.querySelector('.agent-input-btn--send')).not.toBeNull();
    const checkpointBtn = container.querySelector('.agent-message-error-continue');
    const rerunBtn = container.querySelector('.agent-message-error-rerun');
    expect(checkpointBtn).not.toBeNull();
    const label = checkpointBtn?.getAttribute('aria-label');
    expect(label && label !== 'agent.turnResume.continueFromCheckpoint').toBe(true);
    expect(rerunBtn).not.toBeNull();

    fireEvent.click(checkpointBtn!);
    await waitFor(() => {
      expect(streamAgentMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sid-main',
          content: '帮我梳理第一章冲突',
          resumeTurn: { mode: 'continue', targetUserMessageId: 'u-1' },
        }),
      );
    });

    streamAgentMessage.mockClear();
    useAppStore.setState({
      activeSessionRunning: false,
      agentSessionStatus: 'interrupted',
    });
    rerender(<ReactiveAgentMessages />);

    fireEvent.click(container.querySelector('.agent-message-error-rerun')!);
    await waitFor(() => {
      expect(streamAgentMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sid-main',
          content: '帮我梳理第一章冲突',
          resumeTurn: { mode: 'rerun', targetUserMessageId: 'u-1' },
        }),
      );
    });
  });

  it('Touchpoint C: ChainRunCard renders checkpoint continue and abandon buttons when interrupted/error/aborted with completedNodes', () => {
    const onContinueFromCheckpoint = vi.fn();
    const onAbortChain = vi.fn();
    const onRetry = vi.fn();

    const { container } = render(
      <ChainRunCard
        run={{
          runId: 'chain-1',
          status: 'interrupted',
          currentNodeId: 'draft-writer-agent',
          errorNodeId: null,
          completedNodes: ['asset-architect-agent', 'story-planner-agent', 'director-agent'],
          completedNodeCount: 3,
          resumable: true,
          streamText: '已写出的半章正文……',
          streamNodeId: 'draft-writer-agent',
          streaming: false,
          startedAt: 1000,
          updatedAt: 2000,
        }}
        onContinueFromCheckpoint={onContinueFromCheckpoint}
        onAbortChain={onAbortChain}
        onRetry={onRetry}
      />,
    );

    const continueBtn = container.querySelector('.chain-run-card__continue-btn');
    const abortBtn = container.querySelector('.chain-run-card__abort-btn');
    expect(continueBtn).not.toBeNull();
    expect(continueBtn?.textContent).toContain('继续写章（从第 4 步续跑）');
    expect(abortBtn).not.toBeNull();
    expect(abortBtn?.textContent).toContain('放弃本章');

    fireEvent.click(continueBtn!);
    expect(onContinueFromCheckpoint).toHaveBeenCalledTimes(1);

    fireEvent.click(abortBtn!);
    expect(onAbortChain).toHaveBeenCalledTimes(1);
  });

  it('Touchpoint D: WorkbenchTaskCapsule & ChildInspectHeader update bgTasksByChildSession in-place, resume interrupted task, and show AI auto-resumed badge', async () => {
    const resumeAgentBgTask = vi.fn().mockResolvedValue({
      ok: true,
      handle: {
        taskId: 'task-bg-1',
        childSessionId: 'child-bg-1',
        parentSessionId: 'sid-main',
        role: 'researcher-agent',
        status: 'running',
        startedAt: 1000,
      },
      task: {
        taskId: 'task-bg-1',
        projectPath: '/proj/novel',
        parentSessionId: 'sid-main',
        childSessionId: 'child-bg-1',
        role: 'researcher-agent',
        status: 'running',
        notify: 'toast',
        startedAt: 1000,
        updatedAt: 2000,
        resumedBy: 'author',
        autoResumeCount: 0,
      },
    });
    ((window.closureDesktop as any).agent = {
      ...((window.closureDesktop as any).agent ?? {}),
      ...{ resumeAgentBgTask },
    }),
      window.closureDesktop;

    useAppStore.setState({
      agentSessionId: 'child-bg-1',
      agentViewSessionRole: 'child',
      bgTasksByChildSession: {
        'child-bg-1': {
          taskId: 'task-bg-1',
          projectPath: '/proj/novel',
          parentSessionId: 'sid-main',
          childSessionId: 'child-bg-1',
          role: 'researcher-agent',
          notify: 'toast',
          status: 'interrupted',
          startedAt: 1000,
          updatedAt: 1500,
        },
      },
      interruptedWorkItems: [
        {
          id: 'bg-task:task-bg-1',
          kind: 'bg-task',
          projectPath: '/proj/novel',
          sessionId: 'child-bg-1',
          title: '核查地理设定',
          updatedAt: 1500,
          resumable: true,
        },
      ],
    });

    const { container, rerender } = render(
      <div>
        <WorkbenchTaskCapsule
          locale="zh-CN"
          onInspectChild={vi.fn()}
          onOpenDeepCreative={vi.fn()}
          onShowAll={vi.fn()}
        />
        <ChildInspectHeader />
      </div>,
    );

    const capsuleBtn = container.querySelector('.wb-task-capsule.has-interrupted');
    expect(capsuleBtn).not.toBeNull();
    expect(capsuleBtn?.textContent).toContain('1 项中断待恢复');

    const inspectResumeBtn = container.querySelector('.agent-child-inspect-resume');
    expect(inspectResumeBtn).not.toBeNull();
    fireEvent.click(inspectResumeBtn!);

    await waitFor(() => {
      expect(resumeAgentBgTask).toHaveBeenCalledWith({
        taskId: 'task-bg-1',
        initiatedBy: 'author',
      });
    });

    // Verify in-place update under single key 'child-bg-1' and removal from interruptedWorkItems
    const afterResume = useAppStore.getState();
    expect(Object.keys(afterResume.bgTasksByChildSession)).toEqual(['child-bg-1']);
    expect(afterResume.bgTasksByChildSession['child-bg-1']?.status).toBe('running');
    expect(afterResume.interruptedWorkItems).toHaveLength(0);

    // Simulate Leader auto-resume event via bg:task and verify "AI 已自动续跑" badge
    handleAgentStreamEvent(
      {
        getState: useAppStore.getState,
        setState: useAppStore.setState,
      },
      {
        sessionId: 'sid-main',
        projectPath: '/proj/novel',
        type: 'bg:task',
        data: {
          taskId: 'task-bg-1',
          parentSessionId: 'sid-main',
          childSessionId: 'child-bg-1',
          role: 'researcher-agent',
          status: 'running',
          notify: 'toast',
          resumedBy: 'leader',
          autoResumeCount: 1,
        },
      },
    );

    rerender(
      <div>
        <WorkbenchTaskCapsule
          locale="zh-CN"
          onInspectChild={vi.fn()}
          onOpenDeepCreative={vi.fn()}
          onShowAll={vi.fn()}
        />
        <ChildInspectHeader />
      </div>,
    );

    expect(Object.keys(useAppStore.getState().bgTasksByChildSession)).toEqual(['child-bg-1']);
    const autoBadge = container.querySelector('.agent-child-inspect-auto-resumed');
    expect(autoBadge).not.toBeNull();
    expect(autoBadge?.textContent).toContain('AI 已自动续跑');

    // Open capsule popover and check auto-resumed badge + zero nested <button>
    const updatedCapsuleBtn = container.querySelector('.wb-task-capsule');
    expect(updatedCapsuleBtn).not.toBeNull();
    fireEvent.click(updatedCapsuleBtn!);
    expect(document.body.querySelectorAll('button button').length).toBe(0);
    const capsuleAutoBadge = document.body.querySelector('.wb-task-auto-resumed-badge');
    expect(capsuleAutoBadge).not.toBeNull();
    expect(capsuleAutoBadge?.textContent).toContain('AI 已自动续跑');
  });

  it('Stage 1 Review Regressions (#1–#5): deduplicates ChainRunCard vs WritingPausedRun, hides checkpoint buttons when resumable:false or reviewAbort, guards resumeInFlight on done, passes retrySource on ChainRunCard retry, and distinguishes decon/craft badges + busy linkage', async () => {
    const resumeChapterChain = vi.fn().mockResolvedValue({
      runId: 'chain-r1',
      status: 'aborted',
      resumable: false,
      completedNodes: ['asset-architect-agent', 'story-planner-agent'],
      errors: [],
    });
    const streamAgentMessage = vi.fn(
      async (_input: unknown): Promise<StreamAgentMessageResult> => ({ status: 'completed' }),
    );
    ((window.closureDesktop as any).chapter = {
      ...((window.closureDesktop as any).chapter ?? {}),
      ...{ resumeChapterChain },
    }),
      ((window.closureDesktop as any).agent = {
        ...((window.closureDesktop as any).agent ?? {}),
        ...{ streamAgentMessage, getAgentSession: vi.fn(async () => null) },
      }),
      window.closureDesktop;

    // #1 & #4: Resumable error chain without pausedReviewBySession renders ONLY ChainRunCard (no WritingPausedRun duplicate or "检查点不可用"),
    // and ChainRunCard onRetry passes retrySource (preserving original user message without consuming pendingAttachments)
    useAppStore.setState({
      agentSessionId: 'sid-main',
      agentMessages: [{ id: 'u-chain-1', role: 'user', content: '写第三章夜袭', createdAt: 1000 }],
      pendingAttachments: [
        { type: 'file', id: 'draft-att', label: 'unsent.md', path: 'unsent.md' } as never,
      ],
      pausedReviewBySession: {},
      chainRunBySession: {
        'sid-main': {
          sessionId: 'sid-main',
          runId: 'chain-r1',
          status: 'error',
          currentNodeId: 'draft-writer-agent',
          errorNodeId: 'draft-writer-agent',
          completedNodes: ['asset-architect-agent', 'story-planner-agent'],
          completedNodeCount: 2,
          resumable: true,
          streamText: '',
          streamNodeId: null,
          streamRole: null,
          streamPhase: null,
          streaming: false,
          updatedAt: 2000,
        },
      },
      interruptedWorkItems: [
        {
          id: 'chapter-chain:chain-r1',
          kind: 'chapter-chain',
          projectPath: '/proj/novel',
          sessionId: 'sid-main',
          title: '第三章写章链',
          updatedAt: 2000,
          resumable: true,
        },
      ],
    });

    const { container, rerender } = render(<ReactiveAgentMessages />);
    expect(container.querySelector('.chain-run-card')).not.toBeNull();
    // WritingPausedRun must NOT mount when pausedReviewBySession has no incompleteOutput
    expect(container.querySelector('.writing-paused')).toBeNull();
    expect(container.textContent).not.toContain('检查点不可用');

    // #4: Click ChainRunCard retry button -> uses retrySource (attachments: [], NOT pendingAttachments)
    const chainRetryBtn = container.querySelector('.chain-run-card .agent-message-error-retry');
    expect(chainRetryBtn).not.toBeNull();
    fireEvent.click(chainRetryBtn!);
    await waitFor(() => {
      expect(streamAgentMessage).toHaveBeenCalledWith({
        sessionId: 'sid-main',
        content: '写第三章夜袭',
        attachments: [],
      });
    });

    // Reset running flag to test #3 & #2
    useAppStore.setState({ activeSessionRunning: false });
    rerender(<ReactiveAgentMessages />);

    // #3: When reviewResumingBySession['sid-main'] === true on a running resumed chain (without pausedReview),
    // an unrelated 'done' stream event must NOT prematurely mark chainRunBySession['sid-main'] as 'aborted'
    useAppStore.setState((s) => ({
      reviewResumingBySession: { ...s.reviewResumingBySession, 'sid-main': true },
      chainRunBySession: {
        ...s.chainRunBySession,
        'sid-main': { ...s.chainRunBySession['sid-main']!, status: 'running' },
      },
    }));
    handleAgentStreamEvent({ getState: useAppStore.getState, setState: useAppStore.setState }, {
      sessionId: 'sid-main',
      projectPath: '/proj/novel',
      type: 'done',
      data: {},
    } as never);
    expect(useAppStore.getState().chainRunBySession['sid-main']?.status).toBe('running');

    // #2: Clicking "放弃本章" (reviewAbort) sets resumable: false, hides checkpoint buttons, and prunes interruptedWorkItems
    useAppStore.setState((s) => ({
      reviewResumingBySession: { ...s.reviewResumingBySession, 'sid-main': false },
      chainRunBySession: {
        ...s.chainRunBySession,
        'sid-main': { ...s.chainRunBySession['sid-main']!, status: 'error', resumable: true },
      },
    }));
    rerender(<ReactiveAgentMessages />);
    const abortChainBtn = container.querySelector('.chain-run-card__abort-btn');
    expect(abortChainBtn).not.toBeNull();
    fireEvent.click(abortChainBtn!);
    await waitFor(() => {
      expect(resumeChapterChain).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sid-main', action: 'abort' }),
      );
    });
    rerender(<ReactiveAgentMessages />);
    expect(useAppStore.getState().chainRunBySession['sid-main']?.resumable).toBe(false);
    expect(useAppStore.getState().interruptedWorkItems).toHaveLength(0);
    expect(container.querySelector('.chain-run-card__continue-btn')).toBeNull();
    expect(container.querySelector('.chain-run-card__abort-btn')).toBeNull();

    // #5: Decon & craft-distill distinct badges (no raw i18n keys) + cross-component busy linkage
    useAppStore.setState({
      resumingBgTaskIds: ['t-busy'],
      bgTasksByChildSession: {
        'child-busy': {
          taskId: 't-busy',
          projectPath: '/proj/novel',
          parentSessionId: 'sid-main',
          childSessionId: 'child-busy',
          role: 'researcher-agent',
          notify: 'toast',
          status: 'interrupted',
          startedAt: 1000,
          updatedAt: 1500,
        },
      },
      interruptedWorkItems: [
        {
          id: 'decon:job-1',
          kind: 'decon',
          projectPath: '/proj/novel',
          title: '《诡秘之主》拆书任务',
          updatedAt: 2100,
          resumable: true,
        },
        {
          id: 'craft:mat-1',
          kind: 'craft-distill',
          projectPath: '/proj/novel',
          title: '悬疑开篇技法萃取',
          updatedAt: 2200,
          resumable: true,
        },
        {
          id: 'bg:t-busy',
          kind: 'bg-task',
          projectPath: '/proj/novel',
          sessionId: 'child-busy',
          title: '忙碌子代理',
          updatedAt: 2300,
          resumable: true,
        },
      ],
    });

    const bannerRender = render(<InterruptedWorkBanner />);
    expect(bannerRender.container.textContent).toContain('1 项拆书解析');
    expect(bannerRender.container.textContent).toContain('1 项技法萃取');
    const expandBtn = bannerRender.container.querySelector('.interrupted-work-banner__toggle-btn');
    fireEvent.click(expandBtn!);
    const kindBadges = Array.from(
      bannerRender.container.querySelectorAll('.interrupted-work-banner__item-kind'),
    ).map((el) => el.textContent);
    expect(kindBadges).toEqual(['拆书', '技法萃取', '子代理']);
    expect(bannerRender.container.textContent).not.toContain('agent.interruptedBanner.');

    // Cross-component busy linkage: bg:t-busy row buttons are disabled while resumingBgTaskIds includes 't-busy'
    const bgRow = bannerRender.container.querySelector('[data-item-kind="bg-task"]');
    const bgResumeBtn = Array.from(bgRow!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('续跑中'),
    );
    expect(bgResumeBtn).toBeDefined();
    expect((bgResumeBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('Regression: ChainRunCard renders hydrated RunChapterChainSummary without currentNodeId/errorNodeId crash', () => {
    const onContinueFromCheckpoint = vi.fn();
    const { container } = render(
      <ChainRunCard
        run={
          {
            runId: 'hydrated-chain-1',
            status: 'error',
            resumable: true,
            completedNodes: ['asset-architect-agent', 'story-planner-agent', 'director-agent'],
            completedNodeCount: 3,
            failedNodeId: 'draft-writer-agent',
            partialDraftSaved: true,
            draftText: '从磁盘检查点恢复的半章正文草稿。',
            streamText: '',
            streaming: false,
            startedAt: 1000,
            updatedAt: 2000,
          } as any
        }
        onContinueFromCheckpoint={onContinueFromCheckpoint}
      />,
    );

    expect(container.textContent).toContain('从磁盘检查点恢复的半章正文草稿。');
    const continueBtn = container.querySelector('.chain-run-card__continue-btn');
    expect(continueBtn).not.toBeNull();
    expect(continueBtn?.textContent).toContain('继续写章（从第 4 步续跑）');
  });

  it('Strict per-project isolation: filters foreign/unscoped items, scopes batch recover/dismiss to active project, and isolates temporary banner dismissal across A -> B -> A switches', async () => {
    const projA = {
      path: 'C:\\Proj\\NovelA\\',
      name: 'Novel A',
      createdAt: '2026-11-15T00:00:00Z',
      updatedAt: '2026-11-15T00:00:00Z',
    };
    const projB = {
      path: 'C:\\Proj\\NovelB',
      name: 'Novel B',
      createdAt: '2026-11-15T00:00:00Z',
      updatedAt: '2026-11-15T00:00:00Z',
    };

    const recoverInterruptedWork = vi
      .fn()
      .mockImplementation(async (input: { itemIds?: string[]; action?: string }) => ({
        ok: true,
        resumedIds: input.action === 'resume' ? (input.itemIds ?? []) : [],
        dismissedIds: input.action === 'dismiss' ? (input.itemIds ?? []) : [],
        failed: [],
      }));
    const listInterruptedWork = vi.fn();
    ((window.closureDesktop as any).agent = {
      ...((window.closureDesktop as any).agent ?? {}),
      ...{ recoverInterruptedWork, listInterruptedWork },
    }),
      window.closureDesktop;

    // 1. No active project -> banner must be hidden even if stale items exist in store
    useAppStore.setState({
      currentProject: null,
      interruptedWorkItems: [
        {
          id: 'chain:a-1',
          kind: 'chapter-chain',
          projectPath: 'c:/proj/novela',
          sessionId: 'sid-a1',
          title: '写章流水线 · 第一章',
          updatedAt: 1000,
          resumable: true,
        },
      ],
    });
    const { container, rerender } = render(<InterruptedWorkBanner />);
    expect(container.querySelector('.interrupted-work-banner')).toBeNull();

    // 2. Active Project A with ONLY foreign Project B or missing-projectPath items -> hidden
    useAppStore.setState({
      currentProject: projA as never,
      interruptedWorkItems: [
        {
          id: 'chain:b-only',
          kind: 'chapter-chain',
          projectPath: 'C:/Proj/NovelB',
          sessionId: 'sid-b1',
          title: '写章流水线 · B项目第二章',
          updatedAt: 2000,
          resumable: true,
        },
        {
          id: 'decon:orphan-no-path',
          kind: 'decon',
          projectPath: '',
          title: '全局拆书残留',
          updatedAt: 2100,
          resumable: true,
        },
      ],
    });
    rerender(<InterruptedWorkBanner />);
    expect(container.querySelector('.interrupted-work-banner')).toBeNull();

    // 3. Mixed Project A (slash/case variant 'c:/proj/novela') + Project B items -> renders ONLY Project A
    const mixedItems = [
      {
        id: 'chain:a-1',
        kind: 'chapter-chain' as const,
        projectPath: 'c:/proj/novela',
        sessionId: 'sid-a1',
        title: '写章流水线 · A项目第一章',
        updatedAt: 3000,
        resumable: true,
      },
      {
        id: 'decon:a-2',
        kind: 'decon' as const,
        projectPath: 'C:\\PROJ\\NOVELA',
        title: '拆书 · A项目样本',
        updatedAt: 3100,
        resumable: true,
      },
      {
        id: 'chain:b-1',
        kind: 'chapter-chain' as const,
        projectPath: 'C:/Proj/NovelB',
        sessionId: 'sid-b1',
        title: '写章流水线 · B项目第五章',
        updatedAt: 3200,
        resumable: true,
      },
    ];
    useAppStore.setState({
      currentProject: projA as never,
      interruptedWorkItems: mixedItems,
    });
    rerender(<InterruptedWorkBanner />);

    const bannerA = container.querySelector('.interrupted-work-banner');
    expect(bannerA).not.toBeNull();
    expect(bannerA?.textContent).toContain('检测到 2 项未完成工作因异常中断');
    expect(bannerA?.textContent).not.toContain('B项目第五章');

    const expandBtn = container.querySelector('.interrupted-work-banner__toggle-btn');
    fireEvent.click(expandBtn!);
    const renderedTitlesA = Array.from(
      container.querySelectorAll('.interrupted-work-banner__item-title'),
    ).map((el) => el.textContent);
    expect(renderedTitlesA).toEqual(['写章流水线 · A项目第一章', '拆书 · A项目样本']);

    // Batch recoverAll in Project A scopes strictly to Project A's path & visible itemIds, preserving Project B's item
    const recoverAllBtn = container.querySelector('.interrupted-work-banner__recover-btn');
    fireEvent.click(recoverAllBtn!);
    await waitFor(() => {
      expect(recoverInterruptedWork).toHaveBeenCalledWith({
        projectPath: 'C:\\Proj\\NovelA\\',
        itemIds: ['chain:a-1', 'decon:a-2'],
        action: 'resume',
      });
    });
    expect(useAppStore.getState().interruptedWorkItems.map((i) => i.id)).toEqual(['chain:b-1']);

    // Re-seed mixed items and verify batch dismissAll also scopes strictly to Project A
    recoverInterruptedWork.mockClear();
    useAppStore.setState({ interruptedWorkItems: mixedItems });
    rerender(<InterruptedWorkBanner />);
    const dismissAllBtn = container.querySelector('.interrupted-work-banner__dismiss-all-btn');
    fireEvent.click(dismissAllBtn!);
    await waitFor(() => {
      expect(recoverInterruptedWork).toHaveBeenCalledWith({
        projectPath: 'C:\\Proj\\NovelA\\',
        itemIds: ['chain:a-1', 'decon:a-2'],
        action: 'dismiss',
      });
    });
    expect(useAppStore.getState().interruptedWorkItems.map((i) => i.id)).toEqual(['chain:b-1']);

    // 4. Project switching A -> B -> A isolates temporary dismissal ('×') per project
    useAppStore.setState({
      currentProject: projA as never,
      interruptedWorkItems: mixedItems,
      interruptedBannerDismissed: false,
      interruptedBannerDismissedByProject: {},
    });
    rerender(<InterruptedWorkBanner />);
    const closeBtnA = container.querySelector('.interrupted-work-banner__close-btn');
    expect(closeBtnA).not.toBeNull();
    fireEvent.click(closeBtnA!);
    rerender(<InterruptedWorkBanner />);
    expect(container.querySelector('.interrupted-work-banner')).toBeNull();

    // Switch A -> B via store project switch reset + loadInterruptedWork
    listInterruptedWork.mockResolvedValueOnce({
      items: [
        {
          id: 'chain:b-1',
          kind: 'chapter-chain',
          projectPath: 'c:/proj/novelb',
          sessionId: 'sid-b1',
          title: '写章流水线 · B项目第五章',
          updatedAt: 3200,
          resumable: true,
        },
        // Even if backend returned a rogue foreign item, loadInterruptedWork drops it
        {
          id: 'decon:rogue-a',
          kind: 'decon',
          projectPath: 'c:/proj/novela',
          title: 'A项目串入项',
          updatedAt: 3300,
          resumable: true,
        },
      ],
    });
    useAppStore.setState({ currentProject: projB as never });
    (
      useAppStore.getState() as unknown as { resetAgentForProjectSwitch: () => void }
    ).resetAgentForProjectSwitch();
    await useAppStore.getState().loadInterruptedWork();
    rerender(<InterruptedWorkBanner />);

    // Project B banner is NOT dismissed, NOT expanded from A, and contains ONLY B's item
    const bannerB = container.querySelector('.interrupted-work-banner');
    expect(bannerB).not.toBeNull();
    expect(bannerB?.textContent).toContain('写章流水线 · B项目第五章');
    expect(bannerB?.textContent).not.toContain('A项目串入项');
    expect(container.querySelector('.interrupted-work-banner__list')).toBeNull();

    // Switch B -> A: Project A's temporary dismissal is still remembered while Project A still has items
    listInterruptedWork.mockResolvedValueOnce({
      items: [mixedItems[0]!],
    });
    useAppStore.setState({ currentProject: projA as never });
    (
      useAppStore.getState() as unknown as { resetAgentForProjectSwitch: () => void }
    ).resetAgentForProjectSwitch();
    await useAppStore.getState().loadInterruptedWork();
    rerender(<InterruptedWorkBanner />);
    expect(useAppStore.getState().interruptedBannerDismissed).toBe(true);
    expect(container.querySelector('.interrupted-work-banner')).toBeNull();

    // Once Project A becomes clean (0 items), its temporary dismissal resets so future interruptions appear
    listInterruptedWork.mockResolvedValueOnce({ items: [] });
    await useAppStore.getState().loadInterruptedWork();
    expect(useAppStore.getState().interruptedBannerDismissed).toBe(false);
    expect(useAppStore.getState().interruptedBannerDismissedByProject).toEqual({});
  });

  it('BUG-P2-02: InterruptedWorkBanner & humanizeChainNodeId map all 23 nodes and unknown kebab IDs into 10-language labels without exposing brief-reviewer-node', () => {
    const zhT = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);
    const enT = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);

    // Every single one of the 23 catalog nodes maps to human-readable text (not kebab-case id)
    for (const nodeId of Object.keys(CHAIN_NODE_CATALOG)) {
      const zhLabel = humanizeChainNodeId(nodeId, zhT);
      const enLabel = humanizeChainNodeId(nodeId, enT);
      expect(zhLabel).not.toBe(nodeId);
      expect(zhLabel).not.toMatch(/-(?:node|agent)$/);
      expect(enLabel).not.toBe(nodeId);
      expect(enLabel).not.toMatch(/-(?:node|agent)$/);
    }

    // Unknown internal node ID gracefully falls back to localized label instead of raw kebab-case
    expect(humanizeChainNodeId('mystery-internal-node', zhT)).toBe('处理步骤');
    expect(humanizeChainNodeId('mystery-internal-node', enT)).toBe('Processing step');

    // Structured chain item renders localized node label, never raw `brief-reviewer-node`
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      interruptedWorkItems: [
        {
          id: 'chain:ch03',
          kind: 'chapter-chain',
          projectPath: '/proj/novel',
          sessionId: 'sid-main',
          title: '写章流水线 · 第 3 章',
          detail: '已完成 1/23 个节点 · 出错节点：brief-reviewer-node',
          status: 'error',
          completedNodeCount: 1,
          totalNodeCount: 23,
          failedNodeId: 'brief-reviewer-node',
          updatedAt: Date.now(),
          resumable: true,
        },
      ],
    });
    const { container } = render(<InterruptedWorkBanner />);
    const banner = container.querySelector('.interrupted-work-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('已完成 1/23 个节点');
    expect(banner?.textContent).toContain('规划审核');
    expect(banner?.textContent).not.toContain('brief-reviewer-node');

    // Legacy freeform detail without structured fields also sanitizes inline node IDs
    const formattedLegacy = formatInterruptedWorkDetail(
      {
        id: 'chain:legacy',
        kind: 'chapter-chain',
        title: '旧任务',
        detail: '已完成 2/23 个节点 · 出错节点：brief-reviewer-node',
        updatedAt: 1,
      },
      enT,
    );
    expect(formattedLegacy).not.toContain('brief-reviewer-node');
    expect(formattedLegacy).toContain(translate('en-US', 'chain.node.brief-reviewer-node'));
  });
});
