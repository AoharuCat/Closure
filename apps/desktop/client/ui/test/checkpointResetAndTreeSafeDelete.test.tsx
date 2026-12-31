import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentAttentionRail } from '../src/features/agent-panel/AgentAttentionRail';
import {
  AgentMessageItem,
  ManuscriptOriginContext,
} from '../src/features/agent-panel/AgentMessageItem';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { AssistantTurnTrace } from '../src/features/agent-panel/TurnTrace';
import { ChainOutcome } from '../src/features/writing/ChainOutcome';
import { ProjectTree } from '../src/features/project-tree/ProjectTree';
import { useSafeDeleteStore } from '../src/features/safe-delete';
import { unmountSafeDeletePortal } from '../src/features/safe-delete/safeDeletePortal';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { normalizeProjectPathForCompare } from '../src/shared/store/projectRunBusy';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import type { ChainRunState } from '../src/shared/store/chainStreamBuffer';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const BROKEN_CHECKPOINT_ERR =
  'admission-authority(policy-denied): native-chapter-checkpoint-current-unavailable';
const BROKEN_CHECKPOINT_TERMINAL_ERR =
  'admission-authority(policy-denied): native-chapter-checkpoint-terminal';

function baseRun(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-cp',
    status: 'error',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: 'draft-writer',
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: Date.now(),
    ...over,
  };
}

function makeMessage(over: Partial<AgentMessage>): AgentMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    content: '',
    createdAt: 1700000000,
    ...over,
  } as AgentMessage;
}

describe('Broken checkpoint reset actions & ProjectTree chapter safe delete', () => {
  beforeEach(() => {
    localStorage.clear();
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
    useSafeDeleteStore.getState().reset();
    useChapterReviewStore.setState({
      pausedReviewBySession: {},
      reviewResumingBySession: {},
      reviewResumeErrorBySession: {},
    });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-cp',
        name: 'Checkpoint Novel',
        path: '/proj-cp',
        type: 'novel',
      },
    } as any);
    useAppStore.setState({
      agentSessionId: 'sess-cp',
      agentMessages: [],
      agentViewReadonly: false,
      activeSessionRunning: false,
      sessionSwitching: false,
      chainRunBySession: {},
      chainRunAnchorByProject: {},
      chainTimelineBySession: {},
      novelChapters: [],
      openFiles: [],
      activeFilePath: null,
      mainView: 'files',
    } as any);
  });

  afterEach(() => {
    cleanup();
    unmountSafeDeletePortal();
    delete (window as any).closureDesktop;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ChainRunCard renders Reset Broken Checkpoint, calls reviewAbort with omitExpectedRunId, and hides onRetry', () => {
    const abortSpy = vi
      .spyOn(useChapterReviewStore.getState(), 'reviewAbort')
      .mockResolvedValue(undefined);
    const onRetry = vi.fn();

    render(
      <ClosureFluentProvider>
        <ChainRunCard
          sessionId="sess-cp"
          run={baseRun({
            resumable: false,
            errorMessage: BROKEN_CHECKPOINT_ERR,
          })}
          onRetry={onRetry}
        />
      </ClosureFluentProvider>,
    );

    const resetBtn = screen.getByTestId('chain-run-card-reset-checkpoint-btn');
    expect(resetBtn).toHaveTextContent(translate('zh-CN', 'writing.outcome.resetBrokenCheckpoint'));
    expect(screen.queryByRole('button', { name: translate('zh-CN', 'agent.retry') })).toBeNull();

    fireEvent.click(resetBtn);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(abortSpy).toHaveBeenCalledWith('sess-cp', undefined, { omitExpectedRunId: true });
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('AgentToolCard auto-expands on broken checkpoint write_chapter failure and wires Reset action', () => {
    const abortSpy = vi
      .spyOn(useChapterReviewStore.getState(), 'reviewAbort')
      .mockResolvedValue(undefined);

    render(
      <ClosureFluentProvider>
        <AgentToolCard
          sessionId="sess-tool"
          result={{
            toolName: 'write_chapter',
            output: `Chapter chain failed: ${BROKEN_CHECKPOINT_ERR}`,
            metadata: { type: 'workbench-chapter-recovery', reason: BROKEN_CHECKPOINT_ERR },
          }}
        />
      </ClosureFluentProvider>,
    );

    const resetBtn = screen.getByTestId('agent-tool-card-reset-checkpoint-btn');
    expect(resetBtn).toBeEnabled();
    expect(resetBtn).toHaveTextContent(translate('zh-CN', 'writing.outcome.resetBrokenCheckpoint'));

    fireEvent.click(resetBtn);
    expect(abortSpy).toHaveBeenCalledWith('sess-tool', undefined, { omitExpectedRunId: true });
  });

  it('AssistantTurnTrace auto-expands outer + inner folds without waiting_user pill and wires originSessionId for real & metadata-only errors', () => {
    const abortSpy = vi
      .spyOn(useChapterReviewStore.getState(), 'reviewAbort')
      .mockResolvedValue(undefined);
    const makeToolStep = (result: { toolName: string; output?: string; metadata?: unknown }) => {
      const msg = makeMessage({ id: 'm-tool', toolResults: [{ toolCallId: 'tc-1', ...result }] });
      return {
        msg,
        step: {
          type: 'tool-result' as const,
          key: 'step-write-ch',
          message: msg,
          result: { toolCallId: 'tc-1', ...result },
        },
      };
    };

    const realCase = makeToolStep({
      toolName: 'write_chapter',
      output: `Chapter chain failed: ${BROKEN_CHECKPOINT_ERR}`,
      metadata: { type: 'workbench-chapter-recovery', reason: BROKEN_CHECKPOINT_ERR },
    });
    const { container, rerender } = render(
      <ClosureFluentProvider>
        <ManuscriptOriginContext.Provider value="sess-trace">
          <AssistantTurnTrace
            steps={[realCase.step]}
            allMessages={[realCase.msg]}
            lastMessage={realCase.msg}
            agentLoading={false}
          />
        </ManuscriptOriginContext.Provider>
      </ClosureFluentProvider>,
    );

    expect(container.querySelector('.agent-trace-summary-header')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(container.querySelector('.agent-trace-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByTestId('agent-trace-waiting-pill')).toBeNull();
    fireEvent.click(screen.getByTestId('agent-tool-card-reset-checkpoint-btn'));
    expect(abortSpy).toHaveBeenCalledWith('sess-trace', undefined, { omitExpectedRunId: true });

    // Metadata-only error (empty output) also expands & renders Reset action without waiting pill
    abortSpy.mockClear();
    const metaOnlyCase = makeToolStep({
      toolName: 'write_chapter',
      output: '',
      metadata: { type: 'workbench-chapter-recovery', reason: BROKEN_CHECKPOINT_TERMINAL_ERR },
    });
    rerender(
      <ClosureFluentProvider>
        <ManuscriptOriginContext.Provider value="sess-meta">
          <AssistantTurnTrace
            steps={[metaOnlyCase.step]}
            allMessages={[metaOnlyCase.msg]}
            lastMessage={metaOnlyCase.msg}
            agentLoading={false}
          />
        </ManuscriptOriginContext.Provider>
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('agent-trace-waiting-pill')).toBeNull();
    fireEvent.click(screen.getByTestId('agent-tool-card-reset-checkpoint-btn'));
    expect(abortSpy).toHaveBeenCalledWith('sess-meta', undefined, { omitExpectedRunId: true });
  });

  it('AgentAttentionRail renders localized checkpoint copy + Reset button, suppresses retry/continue, and clears error only on success', async () => {
    const abortSpy = vi
      .spyOn(useChapterReviewStore.getState(), 'reviewAbort')
      .mockResolvedValueOnce({ status: 'retained', reason: 'error' })
      .mockResolvedValueOnce({ status: 'consumed' });
    const onClearAgentError = vi.fn();
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);

    render(
      <ClosureFluentProvider>
        <AgentAttentionRail
          resolvedLocale="zh-CN"
          projectPath="/proj-cp"
          sessionId="sess-rail"
          enhancedStatus="idle"
          enhancedGoals={[]}
          onRetryEnhanced={vi.fn()}
          hasLiveChatEnhancedGoal={false}
          isDialoguePendingError={false}
          showNativeResponseUnavailable={false}
          showTurnStoppedLine={false}
          hasSessionTailError
          error={BROKEN_CHECKPOINT_ERR}
          generating={false}
          retryScope={{ sessionId: 'sess-rail', projectPath: '/proj-cp', disabled: false }}
          retryMessage={{ id: 'u-1', content: '继续写下一章' }}
          hasTurnCheckpoint
          onRetryMessage={vi.fn()}
          onResumeContinue={vi.fn()}
          onResumeRerun={vi.fn()}
          onClearAgentError={onClearAgentError}
          t={t}
        />
      </ClosureFluentProvider>,
    );

    expect(
      screen.getByText(translate('zh-CN', 'agent.errorNativeCheckpointCurrentUnavailable')),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: translate('zh-CN', 'agent.retry') })).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: translate('zh-CN', 'agent.turnResume.continueFromCheckpoint'),
      }),
    ).toBeNull();

    const resetBtn = screen.getByTestId('agent-attention-reset-checkpoint-btn');
    fireEvent.click(resetBtn);
    await waitFor(() => expect(abortSpy).toHaveBeenCalledTimes(1));
    expect(onClearAgentError).not.toHaveBeenCalled();

    fireEvent.click(resetBtn);
    await waitFor(() => expect(onClearAgentError).toHaveBeenCalledTimes(1));
    expect(abortSpy).toHaveBeenLastCalledWith('sess-rail', undefined, { omitExpectedRunId: true });
  });

  it('AgentMessages keeps NativeOutcomeAlertBanner + Reset clickable post-restart when interrupted with error=null', async () => {
    const abortSpy = vi
      .spyOn(useChapterReviewStore.getState(), 'reviewAbort')
      .mockResolvedValue({ status: 'consumed' });
    useAppStore.setState({
      agentSessionId: 'sess-cp',
      agentSessionStatus: 'interrupted',
      agentError: null,
    } as any);
    const messages = [
      makeMessage({ id: 'u-1', role: 'user', content: '写第2章' }),
      makeMessage({
        id: 'a-1',
        role: 'assistant',
        content: '',
        nativeOutcome: { status: 'failed', errorMessage: BROKEN_CHECKPOINT_ERR },
      }),
    ];

    render(
      <ClosureFluentProvider>
        <AgentMessages messages={messages} loading={false} error={null} />
      </ClosureFluentProvider>,
    );

    expect(
      screen.getByText(translate('zh-CN', 'agent.errorNativeCheckpointCurrentUnavailable')),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: translate('zh-CN', 'agent.turnResume.continueFromCheckpoint'),
      }),
    ).toBeNull();
    const bannerResetBtn = screen.getByTestId('agent-message-reset-checkpoint-btn');
    expect(bannerResetBtn).toBeEnabled();
    fireEvent.click(bannerResetBtn);
    await waitFor(() =>
      expect(abortSpy).toHaveBeenCalledWith('sess-cp', undefined, { omitExpectedRunId: true }),
    );
    expect(useAppStore.getState().agentSessionStatus).toBe('idle');
  });

  it('ChainOutcome uses unified BrokenCheckpointResetAction and respects readonly & sandbox guards', () => {
    const run = baseRun({
      resumable: false,
      errorMessage: BROKEN_CHECKPOINT_TERMINAL_ERR,
    });
    useAppStore.setState({ agentViewReadonly: true } as any);
    const { rerender } = render(
      <ClosureFluentProvider>
        <ChainOutcome sessionId="sess-cp" run={run} timeline={undefined} />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('writing-outcome-reset-checkpoint-btn')).toBeDisabled();

    useAppStore.setState({
      agentViewReadonly: false,
      currentProject: {
        projectId: '00000',
        name: 'Sandbox',
        path: '/proj-cp',
        type: 'novel',
        isSandboxShowcase: true,
      },
    } as any);
    rerender(
      <ClosureFluentProvider>
        <ChainOutcome sessionId="sess-cp" run={run} timeline={undefined} />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('writing-outcome-reset-checkpoint-btn')).toBeDisabled();
  });

  it('AgentMessageItem renders Reset button beneath native checkpoint error and respects readonly/sandbox/busy guards', () => {
    const abortSpy = vi
      .spyOn(useChapterReviewStore.getState(), 'reviewAbort')
      .mockResolvedValue(undefined);
    const msg = makeMessage({
      id: 'm-cp',
      nativeOutcome: {
        status: 'failed',
        errorMessage: BROKEN_CHECKPOINT_ERR,
      },
    });

    const { rerender } = render(
      <ClosureFluentProvider>
        <AgentMessageItem message={msg} manuscriptSessionId="sess-origin" />
      </ClosureFluentProvider>,
    );

    expect(
      screen.getByText(translate('zh-CN', 'agent.errorNativeCheckpointCurrentUnavailable')),
    ).toBeInTheDocument();
    const resetBtn = screen.getByTestId('agent-message-reset-checkpoint-btn');
    expect(resetBtn).toBeEnabled();
    expect(resetBtn).toHaveAttribute(
      'aria-label',
      translate('zh-CN', 'writing.outcome.resetBrokenCheckpoint'),
    );
    fireEvent.click(resetBtn);
    expect(abortSpy).toHaveBeenCalledWith('sess-origin', undefined, { omitExpectedRunId: true });

    // Disabled when readonly
    useAppStore.setState({ agentViewReadonly: true } as any);
    rerender(
      <ClosureFluentProvider>
        <AgentMessageItem message={msg} manuscriptSessionId="sess-origin" />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('agent-message-reset-checkpoint-btn')).toBeDisabled();

    // Disabled when sandbox showcase
    useAppStore.setState({
      agentViewReadonly: false,
      currentProject: {
        projectId: '00000',
        name: 'Sandbox',
        path: '/proj-cp',
        type: 'novel',
        isSandboxShowcase: true,
      },
    } as any);
    rerender(
      <ClosureFluentProvider>
        <AgentMessageItem message={msg} manuscriptSessionId="sess-origin" />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('agent-message-reset-checkpoint-btn')).toBeDisabled();

    // Disabled & busy label while reviewAbort is in flight
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-cp',
        name: 'Checkpoint Novel',
        path: '/proj-cp',
        type: 'novel',
      },
    } as any);
    useChapterReviewStore.setState({
      reviewResumingBySession: { 'sess-origin': true },
    });
    rerender(
      <ClosureFluentProvider>
        <AgentMessageItem message={msg} manuscriptSessionId="sess-origin" />
      </ClosureFluentProvider>,
    );
    const busyBtn = screen.getByTestId('agent-message-reset-checkpoint-btn');
    expect(busyBtn).toBeDisabled();
    expect(busyBtn).toHaveAttribute('aria-busy', 'true');
    expect(busyBtn).toHaveTextContent(translate('zh-CN', 'agent.reviewResuming'));
    expect(busyBtn).toHaveAttribute('aria-label', translate('zh-CN', 'agent.reviewResuming'));
  });

  it('ProjectTree right-click on chapters/第01章.md opens SafeDeleteModal (never raw fs.deleteEntry)', async () => {
    const deleteEntry = vi.fn(async () => true);
    const readDirectory = vi.fn(async (_dir: string, _depth?: number) => [
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [{ name: '第01章.md', path: '/chapters/第01章.md', isDir: false }],
      },
    ]);
    (window as any).closureDesktop = {
      fs: { readDirectory, deleteEntry },
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
      safeDelete: {
        scanDeleteImpact: vi.fn(async () => ({
          ok: true,
          report: {
            operationId: 'op-1',
            target: { kind: 'chapter', id: 'ch-01', label: '第一章' },
            summary: { impactedCount: 0, blockingCount: 0 },
            items: [],
          },
        })),
      },
    };
    useAppStore.setState({
      novelChapters: [
        {
          id: 'ch-01',
          title: '第一章',
          sortOrder: 0,
          sections: [{ id: 's-1', title: 'S1', contentFile: 'chapters/第01章.md' }],
        },
      ],
    } as any);

    render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    const chaptersFolder = await screen.findByText('chapters');
    fireEvent.click(chaptersFolder);
    const ch1Node = await screen.findByText('第01章.md');
    fireEvent.contextMenu(ch1Node);

    const safeDeleteItem = await screen.findByTestId('ctx-safe-delete-chapter');
    expect(safeDeleteItem).toHaveTextContent(
      translate('zh-CN', 'overviewSetup.safeDelete_ctxSafeDeleteChapter'),
    );
    expect(safeDeleteItem).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByText(translate('zh-CN', 'contextMenu.delete'))).toBeNull();

    fireEvent.click(safeDeleteItem);
    await waitFor(() => {
      const state = useSafeDeleteStore.getState();
      expect(state.modalOpen).toBe(true);
      expect(state.modalRequest).toMatchObject({
        mode: 'safe_delete',
        projectPath: '/proj-cp',
        target: { kind: 'chapter', id: 'ch-01', label: '第一章' },
        isIntermediateChapter: false,
      });
    });
    expect(deleteEntry).not.toHaveBeenCalled();
  });

  it('ProjectTree disables chapter safe delete during sandbox showcase or active chain run', async () => {
    const deleteEntry = vi.fn(async () => true);
    const readDirectory = vi.fn(async () => [
      {
        name: 'chapters',
        path: '/chapters',
        isDir: true,
        children: [{ name: '第01章.md', path: '/chapters/第01章.md', isDir: false }],
      },
    ]);
    (window as any).closureDesktop = {
      fs: { readDirectory, deleteEntry },
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    };
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: 'Sandbox',
        path: '/proj-cp',
        type: 'novel',
        isSandboxShowcase: true,
      },
      novelChapters: [
        {
          id: 'ch-01',
          title: '第一章',
          sortOrder: 0,
          sections: [{ id: 's-1', title: 'S1', contentFile: 'chapters/第01章.md' }],
        },
      ],
    } as any);

    render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    fireEvent.click(await screen.findByText('chapters'));
    fireEvent.contextMenu(await screen.findByText('第01章.md'));
    const sandboxItem = await screen.findByTestId('ctx-safe-delete-chapter');
    expect(sandboxItem).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(sandboxItem);
    expect(useSafeDeleteStore.getState().modalOpen).toBe(false);

    // Close menu and test chainRunning guard on a non-sandbox project
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    useAppStore.setState({
      currentProject: {
        projectId: 'proj-cp',
        name: 'Checkpoint Novel',
        path: '/proj-cp',
        type: 'novel',
      },
      chainRunAnchorByProject: { [normalizeProjectPathForCompare('/proj-cp')]: 'sess-run' },
      chainRunBySession: { 'sess-run': baseRun({ sessionId: 'sess-run', status: 'running' }) },
    } as any);

    fireEvent.contextMenu(await screen.findByText('第01章.md'));
    const busyItem = await screen.findByTestId('ctx-safe-delete-chapter');
    expect(busyItem).toHaveAttribute('aria-disabled', 'true');
    expect(deleteEntry).not.toHaveBeenCalled();
  });
});
