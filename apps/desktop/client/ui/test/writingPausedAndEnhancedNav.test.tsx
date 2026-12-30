import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnhancedRuntimeGoal } from '@closure/shared-contracts';
import {
  doesEnhancedGoalMatchSession,
  navigateToEnhancedGoalWorkspace,
  requestScrollWritingPhaseTop,
  resolveEnhancedGoalParentSessionId,
  SCROLL_WRITING_PHASE_TOP_EVENT,
} from '../src/shared/components/enhanced/enhancedGoalState';
import { useEnhancedGenerationRuntime } from '../src/shared/hooks/useEnhancedGenerationRuntime';
import {
  enhancedRuntimeRefKey,
  enhancedRuntimeScopeKey,
  useEnhancedGenerationRuntimeStore,
} from '../src/shared/store/enhancedGenerationRuntimeStore';
import {
  applyChainNodeDone,
  __clearChainStreamState,
  resolveMonotonicCompletedCount,
} from '../src/shared/store/chainStreamBuffer';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';
import { WritingChainHost } from '../src/features/writing/WritingTopStageBar';
import { ChainSessionBar } from '../src/features/writing/ChainSessionBar';
import { WritingPausedRun } from '../src/features/writing/WritingPausedRun';
import { resolveWritingObservedChainSession } from '../src/features/writing/writingPausedRunHelpers';
import { WorkbenchMessageReceipts } from '../src/features/agent-panel/WorkbenchMessageReceipts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';

function makeChapterGoal(overrides: Partial<EnhancedRuntimeGoal> = {}): EnhancedRuntimeGoal {
  return {
    ref: {
      operation: {
        projectPath: '/proj-r26',
        sessionId: 'child-2db36c70',
        originalRequestId: 'req-dd2d4ef1',
      },
      goalKey: 'chapter:{"sessionId":"parent-d7c52ac7","runId":"run-5be83e0f"}',
    },
    family: 'write',
    stage: 'resource-paused',
    running: false,
    completed: false,
    canContinue: true,
    publication: 'unknown',
    revision: 3,
    ...overrides,
  } as EnhancedRuntimeGoal;
}

describe('writingPausedAndEnhancedNav regressions', () => {
  beforeEach(() => {
    __clearChainStreamState();
    __clearAgentEventTracks();
    useEnhancedGenerationRuntimeStore.getState().reset();
    useChapterReviewStore.setState({
      pausedReviewBySession: {},
      reviewResumingBySession: {},
      reviewResumeErrorBySession: {},
    });
    useAppStore.setState({
      currentProject: { projectId: 'p-r26', name: 'R26', path: '/proj-r26', type: 'novel' },
      resolvedLocale: 'zh-CN',
      agentSessionId: 'other-session',
      agentSessions: [],
      agentError: null,
      agentSessionStatus: 'idle',
      agentRunStates: {},
      chainRunBySession: {},
      chainTimelineBySession: {},
      novelChapters: [],
    } as never);
  });

  afterEach(() => {
    cleanup();
    __clearChainStreamState();
    __clearAgentEventTracks();
    useEnhancedGenerationRuntimeStore.getState().reset();
  });

  it('resolves parent sessionId from chapter goalKey and navigates writing run + scroll top', () => {
    const goal = makeChapterGoal();
    expect(resolveEnhancedGoalParentSessionId(goal)).toBe('parent-d7c52ac7');
    expect(doesEnhancedGoalMatchSession(goal, 'parent-d7c52ac7')).toBe(true);
    expect(doesEnhancedGoalMatchSession(goal, 'child-2db36c70')).toBe(true);
    expect(doesEnhancedGoalMatchSession(goal, 'unrelated')).toBe(false);

    const setActivePage = vi.fn();
    const setWritingView = vi.fn();
    const setAgentExpanded = vi.fn();
    const setSelectedChainSessionId = vi.fn();
    const switchAgentSession = vi.fn();
    const onScrollTop = vi.fn();
    window.addEventListener(SCROLL_WRITING_PHASE_TOP_EVENT, onScrollTop);

    navigateToEnhancedGoalWorkspace(goal, {
      setActivePage,
      setWritingView,
      setAgentExpanded,
      setSelectedChainSessionId,
      switchAgentSession,
      agentSessionId: 'other-session',
    });
    window.removeEventListener(SCROLL_WRITING_PHASE_TOP_EVENT, onScrollTop);

    expect(setActivePage).toHaveBeenCalledWith('writing');
    expect(setWritingView).toHaveBeenCalledWith('run');
    expect(setAgentExpanded).toHaveBeenCalledWith(false);
    expect(setSelectedChainSessionId).toHaveBeenCalledWith('parent-d7c52ac7');
    expect(switchAgentSession).toHaveBeenCalledWith('parent-d7c52ac7');
    expect(onScrollTop).toHaveBeenCalledTimes(1);
  });

  it('surfaces live child-session chapter enhanced goals under parent session scope without leaking terminal ones', () => {
    const paused = makeChapterGoal();
    const completed = makeChapterGoal({
      ref: {
        operation: {
          projectPath: '/proj-r26',
          sessionId: 'child-done',
          originalRequestId: 'req-done',
        },
        goalKey: 'chapter:{"sessionId":"parent-d7c52ac7","runId":"run-done"}',
      },
      stage: 'completed' as EnhancedRuntimeGoal['stage'],
      completed: true,
      canContinue: false,
      originalWorkflowPending: false,
      publication: 'confirmed',
    });
    useEnhancedGenerationRuntimeStore.setState({
      snapshots: {},
      entries: {
        [enhancedRuntimeRefKey(paused.ref)]: { goal: paused, busy: null },
        [enhancedRuntimeRefKey(completed.ref)]: { goal: completed, busy: null },
      },
      refresh: vi.fn(async () => undefined),
    });

    const { result } = renderHook(() =>
      useEnhancedGenerationRuntime({
        kind: 'session',
        projectPath: '/proj-r26',
        sessionId: 'parent-d7c52ac7',
      }),
    );
    expect(result.current.goals.map((g) => g.goal.ref.operation.originalRequestId)).toEqual([
      'req-dd2d4ef1',
    ]);

    // When the authoritative project-wide '*' snapshot omits an archived/dropped entry, do not resurrect it.
    const wildcardKey = enhancedRuntimeScopeKey({
      kind: 'session',
      projectPath: '/proj-r26',
      sessionId: '*',
    });
    useEnhancedGenerationRuntimeStore.setState({
      snapshots: { [wildcardKey]: { status: 'available', refs: [] } },
    });
    const archivedCheck = renderHook(() =>
      useEnhancedGenerationRuntime({
        kind: 'session',
        projectPath: '/proj-r26',
        sessionId: 'parent-d7c52ac7',
      }),
    );
    expect(archivedCheck.result.current.goals).toEqual([]);
    const wildcardCheck = renderHook(() =>
      useEnhancedGenerationRuntime({
        kind: 'session',
        projectPath: '/proj-r26',
        sessionId: '*',
      }),
    );
    expect(wildcardCheck.result.current.goals).toEqual([]);
  });

  it('consumes pending scroll-top flag when WritingChainHost mounts after requestScrollWritingPhaseTop', () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
    const origScrollTo = (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    const scrollToSpy = vi.fn();
    (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo = scrollToSpy;
    try {
      requestScrollWritingPhaseTop();
      render(
        <WritingChainHost
          observedChainId={null}
          projectPath="/proj-r26"
          chapterTitle={null}
          resolvedLocale="zh-CN"
          writingEnhancedError={false}
          writingEnhancedGoalsCount={0}
          hasPausedChapterEnhancedGoal={false}
          onRetryEnhanced={() => {}}
          enhancedGoalsNode={null}
          createFirstChapterButton={null}
          emptyStateNode={null}
        />,
      );
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
    } finally {
      rafSpy.mockRestore();
      if (origScrollTo === undefined) {
        delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
      } else {
        (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo = origScrollTo;
      }
    }
  });

  it('renders WritingPausedRun above the chain timeline inside WritingChainHost and scrolls phase to top', () => {
    const pausedRun = {
      sessionId: 'parent-d7c52ac7',
      runId: 'run-paused',
      status: 'paused' as const,
      completedNodes: ['brief-compiler-node', 'draft-writer-agent'],
      currentNodeId: 'route-agent',
      errorNodeId: null,
      streamNodeId: null,
      streamRole: null,
      streamPhase: null,
      streamText: '',
      streaming: false,
      startedAt: 1000,
      updatedAt: 2000,
    };
    rememberSessionProject('parent-d7c52ac7', '/proj-r26');
    useAppStore.setState({
      chainRunBySession: { 'parent-d7c52ac7': pausedRun },
      chainTimelineBySession: {
        'parent-d7c52ac7': {
          entries: [
            {
              nodeId: 'brief-compiler-node',
              seq: 0,
              status: 'done',
              tools: [],
              reasoning: [],
              at: 1000,
            },
          ],
          runEnded: false,
        },
      },
    } as never);

    const { container } = render(
      <WritingChainHost
        observedChainId="parent-d7c52ac7"
        projectPath="/proj-r26"
        chapterTitle="第9章"
        resolvedLocale="zh-CN"
        writingEnhancedError={false}
        writingEnhancedGoalsCount={0}
        hasPausedChapterEnhancedGoal={false}
        onRetryEnhanced={() => {}}
        enhancedGoalsNode={null}
        createFirstChapterButton={null}
        emptyStateNode={null}
      />,
    );

    const pausedEl = container.querySelector('.writing-paused');
    const feedEl = container.querySelector('.writing-timeline');
    expect(pausedEl).not.toBeNull();
    expect(feedEl).not.toBeNull();
    expect(
      Boolean(pausedEl!.compareDocumentPosition(feedEl!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    const phaseEl = container.querySelector('.writing-phase') as HTMLElement;
    phaseEl.scrollTop = 420;
    window.dispatchEvent(new CustomEvent(SCROLL_WRITING_PHASE_TOP_EVENT));
    expect(phaseEl.scrollTop).toBe(0);
  });

  it('keeps displayed chain progress monotonic across self-review loop re-entry', () => {
    const store = useAppStore;
    const sid = 'sess-loop';
    const order = [
      'brief-compiler-node',
      'brief-reviewer-node',
      'revision-optimizer-node',
      'draft-writer-agent',
      'revision-guard-agent',
      'lint-node',
      'multi-review-agent',
      'completeness-verify-node',
      'route-agent',
    ];
    for (const nodeId of order) {
      applyChainNodeDone(store, sid, { runId: 'run-loop', nodeId, status: 'done' });
    }
    expect(resolveMonotonicCompletedCount(store.getState().chainRunBySession[sid]!)).toBe(9);

    applyChainNodeDone(store, sid, {
      runId: 'run-loop',
      nodeId: 'draft-writer-agent',
      status: 'running',
    });
    const afterReenter = store.getState().chainRunBySession[sid]!;
    expect(afterReenter.completedNodes).toHaveLength(3);
    expect(resolveMonotonicCompletedCount(afterReenter)).toBe(9);
  });

  it('clearAgentError resets agentError, agentSessionStatus, and error run phase', () => {
    useAppStore.setState({
      agentSessionId: 'sess-err',
      agentError: 'boom',
      agentSessionStatus: 'error',
      agentRunStates: {
        'sess-err': { phase: 'error', activity: 'failed' },
      },
    } as never);

    useAppStore.getState().clearAgentError();
    const next = useAppStore.getState();
    expect(next.agentError).toBeNull();
    expect(next.agentSessionStatus).toBe('idle');
    expect(next.agentRunStates['sess-err']?.phase).toBe('idle');
  });

  it('WorkbenchMessageReceipts stays collapsed when suppressAutoExpand is active', () => {
    const { container } = render(
      <WorkbenchMessageReceipts
        locale="zh-CN"
        items={[
          {
            input: { id: 'm1', text: '补充指令', createdAt: 1 },
            unconfirmed: false,
            recoveryReason: 'restart',
            receipt: { id: 'm1', state: 'recovery' },
          } as never,
        ]}
        error={false}
        historyError={false}
        historyBusy={false}
        hasMore={false}
        suppressAutoExpand
        onRefresh={() => {}}
        onLoadMore={() => {}}
      />,
    );
    expect(
      container
        .querySelector('[data-testid="workbench-queue-drawer"]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');
  });

  it('ChainSessionBar hides stale superseded paused pills for the same chapter or terminal sessions', () => {
    rememberSessionProject('s-old-ch9', '/proj-r26');
    rememberSessionProject('s-new-ch9', '/proj-r26');
    rememberSessionProject('s-dead', '/proj-r26');
    const baseRun = {
      completedNodes: [],
      currentNodeId: null,
      errorNodeId: null,
      streamNodeId: null,
      streamRole: null,
      streamPhase: null,
      streamText: '',
      streaming: false,
    };
    useChapterReviewStore.setState({
      pausedReviewBySession: {
        's-old-ch9': { type: 'chapter_review', stage: 'final', chapterId: 'ch-9' } as never,
        's-new-ch9': { type: 'chapter_review', stage: 'final', chapterId: 'ch-9' } as never,
      },
    });
    useAppStore.setState({
      novelChapters: [{ id: 'ch-9', title: 'Ch 9', sortOrder: 8, status: 'draft', sections: [] }],
      runOutcomeBySession: { 's-dead': 'aborted' },
      chainRunBySession: {
        's-old-ch9': { ...baseRun, sessionId: 's-old-ch9', status: 'paused', updatedAt: 100 },
        's-new-ch9': { ...baseRun, sessionId: 's-new-ch9', status: 'paused', updatedAt: 200 },
        's-dead': { ...baseRun, sessionId: 's-dead', status: 'paused', updatedAt: 150 },
      },
    } as never);

    const { container } = render(<ChainSessionBar observedChainId="s-new-ch9" />);
    const chips = container.querySelectorAll('.writing-chain-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.getAttribute('data-chain-active')).toBe('true');
  });

  it('ChainSessionBar keeps an older live paused chip when a newer chip for the same chapter is aborted', () => {
    rememberSessionProject('s-live-ch9', '/proj-r26');
    rememberSessionProject('s-aborted-ch9', '/proj-r26');
    const baseRun = {
      completedNodes: [],
      currentNodeId: null,
      errorNodeId: null,
      streamNodeId: null,
      streamRole: null,
      streamPhase: null,
      streamText: '',
      streaming: false,
    };
    useChapterReviewStore.setState({
      pausedReviewBySession: {
        's-live-ch9': { type: 'chapter_review', stage: 'final', chapterId: 'ch-9' } as never,
        's-aborted-ch9': { type: 'chapter_review', stage: 'final', chapterId: 'ch-9' } as never,
      },
    });
    useAppStore.setState({
      novelChapters: [{ id: 'ch-9', title: 'Ch 9', sortOrder: 8, status: 'draft', sections: [] }],
      runOutcomeBySession: { 's-aborted-ch9': 'aborted' },
      chainRunBySession: {
        's-live-ch9': { ...baseRun, sessionId: 's-live-ch9', status: 'paused', updatedAt: 100 },
        's-aborted-ch9': {
          ...baseRun,
          sessionId: 's-aborted-ch9',
          status: 'paused',
          updatedAt: 200,
        },
      },
    } as never);

    const { container } = render(<ChainSessionBar observedChainId={null} />);
    const chips = container.querySelectorAll('.writing-chain-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.getAttribute('data-chain-status')).toBe('paused');
  });

  it('R27-2/R27-3: bypasses stale WeakMap promise on mid-IPC idle transition and retries on mount-after-idle', async () => {
    const mkRun = (sid: string, runId: string) => ({
      sessionId: sid,
      runId,
      status: 'paused' as const,
      completedNodes: ['draft-writer-agent'],
      currentNodeId: 'route-agent',
      errorNodeId: null,
      streamNodeId: null,
      streamRole: null,
      streamPhase: null,
      streamText: '',
      streaming: false,
      startedAt: 1000,
      updatedAt: 2000,
    });
    const mkAvail = (sid: string, runId: string) => ({
      id: sid,
      status: 'paused',
      messages: [],
      pendingQuestions: [],
      currentChapterReviewUnavailable: null,
      currentChapterReview: {
        projectPath: '/proj-r26',
        sessionId: sid,
        runId,
        revision: 1,
        snapshotHash: 'a'.repeat(64),
        at: 3000,
        chapterId: 'ch-10',
        summary: { runId, pausedStage: 'final', draftContent: '终稿' },
      },
    });
    const runningSnap = {
      id: 'sess-r27',
      status: 'running',
      messages: [],
      pendingQuestions: [],
      currentChapterReview: null,
      currentChapterReviewUnavailable: null,
    };
    let resolveStale!: (v: unknown) => void;
    const getAgentSession = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveStale = r;
          }),
      )
      .mockResolvedValueOnce(mkAvail('sess-r27', 'run-r27'));
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { getAgentSession },
    };
    const run = mkRun('sess-r27', 'run-r27');
    useAppStore.setState({
      agentRunStates: { 'sess-r27': { sessionId: 'sess-r27', phase: 'running', updatedAt: 1 } },
      pendingQuestionsBySession: {},
      chainRunBySession: { 'sess-r27': run },
    } as never);
    const view = render(
      <ClosureFluentProvider>
        <WritingPausedRun sessionId="sess-r27" run={run} />
      </ClosureFluentProvider>,
    );
    expect(getAgentSession).toHaveBeenCalledTimes(1);
    act(() => {
      useAppStore.setState({
        agentRunStates: { 'sess-r27': { sessionId: 'sess-r27', phase: 'idle', updatedAt: 2 } },
      } as never);
    });
    await waitFor(() => {
      expect(getAgentSession).toHaveBeenCalledTimes(2);
      const card = view.container.querySelector('.writing-paused');
      expect(card).not.toBeNull();
      expect(card!.classList.contains('writing-paused--handoff')).toBe(false);
      expect(card!.classList.contains('closure-panel--fill')).toBe(false);
    });
    resolveStale(runningSnap);
    cleanup();
    const run2 = mkRun('sess-idle', 'run-idle');
    const getIdle = vi
      .fn()
      .mockResolvedValueOnce(runningSnap)
      .mockResolvedValueOnce(mkAvail('sess-idle', 'run-idle'));
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { getAgentSession: getIdle },
    };
    useAppStore.setState({
      agentRunStates: { 'sess-idle': { sessionId: 'sess-idle', phase: 'idle', updatedAt: 3 } },
      pendingQuestionsBySession: {},
      chainRunBySession: { 'sess-idle': run2 },
    } as never);
    const view2 = render(
      <ClosureFluentProvider>
        <WritingPausedRun sessionId="sess-idle" run={run2} />
      </ClosureFluentProvider>,
    );
    await waitFor(() => {
      const handoff = view2.container.querySelector('.writing-paused--handoff');
      expect(handoff).not.toBeNull();
      expect(handoff!.textContent).toContain(
        translate('zh-CN', 'workbench.continuation.handoffPending'),
      );
    });
    await waitFor(
      () => {
        expect(getIdle).toHaveBeenCalledTimes(2);
        expect(view2.container.querySelector('.writing-paused--handoff')).toBeNull();
      },
      { timeout: 1500 },
    );
  });

  it('R27-4b/P2-2: fresh chat hides terminal failures and newAgentSession clears selectedChainSessionId', async () => {
    const baseAnchor = { '/proj-r26': 'old-s' };
    const resolve = (
      selectedChainSessionId: string | null,
      agentSessionId: string | null,
      status: 'completed' | 'aborted' | 'error' | 'interrupted' | 'running' | 'paused',
      draftSession?: boolean,
    ) =>
      resolveWritingObservedChainSession(
        {
          selectedChainSessionId,
          agentSessionId,
          draftSession,
          chainRunBySession: { 'old-s': { sessionId: 'old-s', status, updatedAt: 2 } as never },
          chainRunAnchorByProject: baseAnchor,
        },
        '/proj-r26',
      );
    for (const status of ['completed', 'aborted', 'error', 'interrupted'] as const) {
      expect(resolve(null, null, status, true)).toBeNull();
      expect(resolve(null, 'fresh-ch10', status)).toBeNull();
      expect(resolve('old-s', 'fresh-ch10', status)).toBe('old-s');
    }
    for (const status of ['running', 'paused'] as const) {
      expect(resolve(null, 'fresh-ch10', status)).toBe('old-s');
    }
    useAppStore.setState({ selectedChainSessionId: 'old-s', agentSessionId: 'old-s' } as never);
    await useAppStore.getState().newAgentSession();
    expect(useAppStore.getState().selectedChainSessionId).toBeNull();
  });
});
