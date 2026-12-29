import { cleanup, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  resumeChapterChain: vi.fn(async () => ({ status: 'paused', errors: [] })),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' as const })),
}));
vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/shared/api/agent')>();
  return { ...original, ...apiMocks };
});

import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { AgentAttentionRail } from '../src/features/agent-panel/AgentAttentionRail';
import {
  __clearWritingRunNavState,
  isViewingWritingRunForSession,
  openWritingRunView,
  resetWritingRunAutoNavForSession,
} from '../src/features/writing/writingRunNavigation';
import { WritingPausedRun } from '../src/features/writing/WritingPausedRun';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { documentBufferRegistry } from '../src/shared/store/documentBufferRegistry';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import {
  __clearChainStreamState,
  applyChainDelta,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';
import { useToastStore } from '../src/shared/store/toastStore';

function baseRun(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-a',
    status: 'running',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: Date.now(),
    ...over,
  };
}

const resetReviewStore = () =>
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
  });

beforeEach(() => {
  apiMocks.resumeChapterChain.mockClear();
  apiMocks.streamAgentMessage.mockClear();
  useToastStore.setState({ toasts: [] });
  resetReviewStore();
  useAppStore.setState({ currentProject: { path: '/proj-a' } } as any);
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    agentSessionId: 'sess-a',
    agentMessages: [],
    activeSessionRunning: false,
    agentViewReadonly: false,
    sessionSwitching: false,
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    chainTimelineBySession: {},
  } as any);
});

afterEach(() => {
  cleanup();
  __clearChainStreamState();
  resetReviewStore();
  useAppStore.setState({
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    chainTimelineBySession: {},
    agentSessionId: null,
    activeSessionRunning: false,
    currentProject: null,
  } as any);
});

describe('ChainRunCard — 终态错误续跑守卫与续跑错误清理', () => {
  it('error 态未显式 resumable=true、授权收回或终态不可恢复码时严格隐藏继续写章按钮，合法 resumable 具稳定 aria-label', () => {
    useAppStore.setState({
      chainRunBySession: {
        'sess-err-no-resumable': baseRun({
          sessionId: 'sess-err-no-resumable',
          status: 'error',
          completedNodes: ['brief-compiler-node', 'draft-writer-agent'],
          completedNodeCount: 2,
          streamText: '已有部分正文',
          errorMessage: 'something failed',
        }),
        'sess-err-revoked': baseRun({
          sessionId: 'sess-err-revoked',
          status: 'error',
          resumable: true,
          completedNodes: ['brief-compiler-node'],
          completedNodeCount: 1,
          errorMessage: 'workbench-legacy-resume-execution-authority-required',
        }),
        'sess-err-tl-revoked': baseRun({
          sessionId: 'sess-err-tl-revoked',
          status: 'error',
          resumable: true,
          completedNodes: ['brief-compiler-node'],
          completedNodeCount: 1,
        }),
        'sess-resumable': baseRun({
          sessionId: 'sess-resumable',
          status: 'error',
          resumable: true,
          completedNodes: ['brief-compiler-node'],
          completedNodeCount: 1,
        }),
      },
      chainTimelineBySession: {
        'sess-err-tl-revoked': {
          entries: [],
          errorMessage: 'durable native cancel-basis revoked',
        },
      },
    } as any);

    for (const sid of ['sess-err-no-resumable', 'sess-err-revoked', 'sess-err-tl-revoked']) {
      const view = render(
        <ChainRunCard sessionId={sid} run={useAppStore.getState().chainRunBySession[sid]} />,
      );
      expect(view.container.querySelector('.chain-run-card__continue-btn')).toBeNull();
      view.unmount();
    }

    const resumableView = render(
      <ChainRunCard
        sessionId="sess-resumable"
        run={useAppStore.getState().chainRunBySession['sess-resumable']}
      />,
    );
    const btn = resumableView.container.querySelector(
      '.chain-run-card__continue-btn',
    ) as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute('aria-label')).toBe('继续写章（从第 2 步续跑）');
    resumableView.unmount();

    const terminalCodes = [
      'native-enhanced-chapter-original-mismatch',
      'native-one-shot-original-live-record-corrupt',
      'native-chapter-checkpoint-corrupt',
      'read-context-checkpoint-scope-changed',
      'admission-authority(policy-denied)',
      'chapter_chain_terminal_error: snapshot invalidated',
    ];
    for (const [idx, code] of terminalCodes.entries()) {
      const sid = `sess-err-terminal-${idx}`;
      const run = baseRun({
        sessionId: sid,
        status: 'error',
        resumable: true,
        completedNodes: ['brief-compiler-node'],
        completedNodeCount: 1,
        errorMessage: code,
      });
      const view = render(<ChainRunCard sessionId={sid} run={run} />);
      expect(view.container.querySelector('.chain-run-card__continue-btn')).toBeNull();
      view.unmount();
    }
  });

  it('点击 onRetry 或新 run 启动时同步清除 useChapterReviewStore.reviewResumeErrorBySession[sid]', async () => {
    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-a': { code: 'error', message: '旧的续跑失败提示' },
      },
    });
    useAppStore.setState({
      chainRunBySession: {
        'sess-a': baseRun({
          runId: 'run-u4-retry',
          status: 'error',
          resumable: false,
          errorNodeId: 'brief-reviewer-node',
        }),
      },
    } as any);

    const { container } = render(
      <AgentMessages
        messages={[{ id: 'u1', role: 'user', content: '继续写第3章', createdAt: 1 } as any]}
        loading={false}
        error={null}
      />,
    );
    const retryBtn = container.querySelector(
      '.chain-run-card-actions .agent-message-error-retry',
    ) as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    await userEvent.click(retryBtn);
    expect(useChapterReviewStore.getState().reviewResumeErrorBySession['sess-a']).toBeUndefined();

    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-a': { code: 'error', message: '旧的续跑失败提示' },
      },
    });
    useAppStore.setState({
      chainRunBySession: {
        'sess-a': baseRun({ runId: 'run-u4-old', status: 'error' }),
      },
    } as any);
    applyChainDelta(useAppStore, 'sess-a', {
      runId: 'run-u4-new',
      nodeId: 'brief-compiler-node',
      role: 'director',
      messageId: 'm-new',
      delta: 'hello',
      seq: 1,
    });
    expect(useChapterReviewStore.getState().reviewResumeErrorBySession['sess-a']).toBeUndefined();
  });

  it('guards auto-nav rising edge, dirty manuscript toast, jump button visibility, and resume incident dedup', async () => {
    __clearWritingRunNavState();
    useToastStore.setState({ toasts: [] } as never);
    const setActivePage = vi.fn();
    const setWritingView = vi.fn();
    const setSelectedChainSessionId = vi.fn();
    const makeStore = (overrides: Record<string, unknown> = {}) => ({
      getState: () => ({
        currentProject: { path: '/proj-nav' },
        activePage: 'outline',
        writingView: 'manuscript' as const,
        writingChapterId: 'ch1',
        novelChapters: [
          { id: 'ch1', sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch1.md' }] },
        ],
        openFiles: [
          {
            path: '/proj-nav/chapters/ch1.md',
            kind: 'markdown',
            content: 'saved',
            savedContent: 'saved',
          },
        ],
        resolvedLocale: 'zh-CN',
        setActivePage,
        setWritingView,
        setSelectedChainSessionId,
        ...overrides,
      }),
    });

    // Wrong project never auto-navigates.
    expect(
      openWritingRunView('sess-x', {
        auto: true,
        projectPath: '/other',
        runKey: 'r1',
        store: makeStore(),
      }),
    ).toBe(false);
    // First rising edge jumps once.
    expect(
      openWritingRunView('sess-x', {
        auto: true,
        projectPath: '/proj-nav',
        runKey: 'preparing:10',
        store: makeStore(),
      }),
    ).toBe(true);
    expect(setSelectedChainSessionId).toHaveBeenCalledWith('sess-x');
    expect(setWritingView).toHaveBeenCalledWith('run');
    expect(setActivePage).toHaveBeenCalledWith('writing');
    // Same run or preparing->runId transition never yanks user back.
    setWritingView.mockClear();
    expect(
      openWritingRunView('sess-x', {
        auto: true,
        projectPath: '/proj-nav',
        runKey: 'run-real-1',
        store: makeStore(),
      }),
    ).toBe(false);
    expect(setWritingView).not.toHaveBeenCalled();
    // Terminal reset clears `${sid}:*` keys and permits next run (or same key) to auto-navigate.
    resetWritingRunAutoNavForSession('sess-x');
    expect(
      openWritingRunView('sess-x', {
        auto: true,
        projectPath: '/proj-nav',
        runKey: 'run-real-2',
        store: makeStore({
          activePage: 'writing',
          openFiles: [
            {
              path: '/proj-nav/chapters/ch1.md',
              kind: 'markdown',
              content: 'dirty!',
              savedContent: 'saved',
            },
          ],
        }),
      }),
    ).toBe(false);
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);

    // documentBufferRegistry dirty, mainView=files, manuscriptInspection, and blocking modals guard auto-nav.
    documentBufferRegistry.set('/proj-nav/chapters/ch1.md', 'dirty-buf', {
      savedText: 'saved',
      dirty: true,
    });
    expect(
      openWritingRunView('sess-x', {
        auto: true,
        projectPath: '/proj-nav',
        runKey: 'r-buf',
        store: makeStore({ activePage: 'writing' }),
      }),
    ).toBe(false);
    documentBufferRegistry.delete('/proj-nav/chapters/ch1.md');
    expect(
      openWritingRunView('sess-x', {
        auto: true,
        projectPath: '/proj-nav',
        runKey: 'r-files',
        store: makeStore({ mainView: 'files' }),
      }),
    ).toBe(false);
    expect(
      openWritingRunView('sess-x', {
        auto: true,
        projectPath: '/proj-nav',
        runKey: 'r-insp',
        store: makeStore({ manuscriptInspection: { id: 1 } }),
      }),
    ).toBe(false);
    useModalStackStore.getState().pushModal({ id: 'test-dlg', priority: 'dialog' });
    expect(
      openWritingRunView('sess-x', {
        auto: true,
        projectPath: '/proj-nav',
        runKey: 'r-modal',
        store: makeStore(),
      }),
    ).toBe(false);
    useModalStackStore.getState().removeModal('test-dlg');

    // Manual call without concrete runKey never poisons auto-nav with `${sid}:active`.
    setWritingView.mockClear();
    expect(openWritingRunView('sess-manual', { store: makeStore() })).toBe(true);
    expect(
      openWritingRunView('sess-manual', {
        auto: true,
        projectPath: '/proj-nav',
        store: makeStore(),
      }),
    ).toBe(true);
    expect(
      isViewingWritingRunForSession(
        {
          activePage: 'writing',
          mainView: 'files',
          writingView: 'run',
          selectedChainSessionId: 'sess-a',
        },
        'sess-a',
      ),
    ).toBe(false);
    expect(
      isViewingWritingRunForSession(
        {
          activePage: 'writing',
          mainView: 'page',
          manuscriptInspection: { id: 1 },
          writingView: 'run',
          selectedChainSessionId: 'sess-a',
        },
        'sess-a',
      ),
    ).toBe(false);

    // Jump button hides on target run view and shows elsewhere.
    useAppStore.setState({
      activePage: 'outline',
      writingView: 'manuscript',
      selectedChainSessionId: null,
    } as never);
    const r1 = render(
      <ChainRunCard sessionId="sess-a" run={baseRun({ sessionId: 'sess-a', status: 'running' })} />,
    );
    expect(r1.getByTestId('chain-run-card-open-run-btn')).toBeTruthy();
    r1.unmount();
    useAppStore.setState({
      activePage: 'writing',
      writingView: 'run',
      selectedChainSessionId: 'sess-a',
    } as never);
    const r2 = render(
      <ChainRunCard sessionId="sess-a" run={baseRun({ sessionId: 'sess-a', status: 'running' })} />,
    );
    expect(r2.queryByTestId('chain-run-card-open-run-btn')).toBeNull();
    r2.unmount();

    // P1-1: Resume error suppresses ONLY matching error/aborted/interrupted chainRun incident (never swallows others).
    const resumeIncident = {
      incidentId: 'inc-resume-1',
      subsystem: 'chapter-chain-resume',
      sessionId: 'sess-a',
      summary: '链段续跑失败：turn-assignment-conflict',
      severity: 'error',
      category: 'unknown',
      at: 1,
      actions: [],
    };
    const renderRail = (
      inlineChainRun: {
        sessionId?: string;
        runId?: string;
        status: string;
        errorMessage?: string;
      } | null,
    ) =>
      render(
        <AgentAttentionRail
          resolvedLocale="zh-CN"
          sessionId="sess-a"
          inlineChainRun={inlineChainRun}
          enhancedStatus="idle"
          enhancedGoals={[]}
          onRetryEnhanced={() => {}}
          hasLiveChatEnhancedGoal={false}
          isDialoguePendingError={false}
          showNativeResponseUnavailable={false}
          showTurnStoppedLine={false}
          hasSessionTailError={false}
          error={null}
          generating={false}
          retryScope={{ sessionId: null, projectPath: null, disabled: true }}
          retryMessage={null}
          hasTurnCheckpoint={false}
          onRetryMessage={() => {}}
          onResumeContinue={() => {}}
          onResumeRerun={() => {}}
          onClearAgentError={() => {}}
          t={(k) => k}
        />,
      );

    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-a': { code: 'error', message: 'turn-assignment-conflict' },
      },
    });
    useAppStore.setState({ runtimeIncidentCards: [resumeIncident] } as never);
    const dedupRail = renderRail({ sessionId: 'sess-a', status: 'error', errorMessage: 'other' });
    expect(dedupRail.queryByTestId('agent-attention-rail')).toBeNull();
    dedupRail.unmount();

    const noCardRail = renderRail(null);
    expect(noCardRail.queryByTestId('agent-attention-rail')).not.toBeNull();
    noCardRail.unmount();

    const pausedRail = renderRail({ sessionId: 'sess-a', status: 'paused' });
    expect(pausedRail.queryByTestId('agent-attention-rail')).not.toBeNull();
    pausedRail.unmount();

    useAppStore.setState({
      runtimeIncidentCards: [{ ...resumeIncident, summary: 'different-error-text' }],
    } as never);
    const diffErrRail = renderRail({ sessionId: 'sess-a', status: 'error', errorMessage: 'other' });
    expect(diffErrRail.queryByTestId('agent-attention-rail')).not.toBeNull();
    diffErrRail.unmount();

    // P1-5: pausedStage 'draft' + researchSuspension renders open-dialogue button and hides view-draft button.
    const suspRun = baseRun({ sessionId: 'sess-susp', runId: 'run-susp', status: 'paused' });
    useAppStore.setState({
      currentProject: { path: '/proj-nav', name: 'Nav', projectId: 'p-nav', type: 'novel' },
      chainRunBySession: { 'sess-susp': suspRun },
      resolvedLocale: 'zh-CN',
    } as never);
    useChapterReviewStore.setState({
      pausedReviewBySession: {
        'sess-susp': {
          type: 'chapter_review',
          stage: 'draft',
          chainRunId: 'run-susp',
          chapterId: 'ch1',
          resumeOptions: ['redo', 'abort'],
          researchSuspension: {
            kind: 'research-suspension',
            reason: 'verify details',
            pendingQuestionIds: ['q1'],
            at: 1,
          },
        } as never,
      },
    });
    const suspView = render(<WritingPausedRun sessionId="sess-susp" run={suspRun} />);
    expect(suspView.getByTestId('writing-paused-open-dialogue-btn')).toBeTruthy();
    expect(suspView.queryByText('查看草稿')).toBeNull();
    suspView.unmount();
  });
});
