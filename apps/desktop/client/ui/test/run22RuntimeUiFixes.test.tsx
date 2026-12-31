// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import type { WorkbenchTaskView } from '@closure/shared-contracts';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { WorkbenchTaskDetails } from '../src/features/agent-panel/WorkbenchTaskDetails';
import { WorkbenchTaskCapsule } from '../src/features/agent-panel/WorkbenchTaskCapsule';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { registerChapterReviewRuntimeHooks } from '../src/shared/store/domainActiveRunRegistry';
import {
  __clearChainStreamState,
  applyChainNodeDone,
  applyChainRunBoundary,
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';

function makeRun(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-r22',
    runId: 'run-1',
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

function makeTaskViewWithCompletedCurrent(): WorkbenchTaskView {
  const operation = { projectPath: '/proj-r22', sessionId: 'child-1', originalRequestId: 'req-1' };
  return {
    projectPath: '/proj-r22',
    workId: 'w-1',
    parentSessionId: 'sess-r22',
    sessionId: 'child-1',
    conversationId: '20',
    operation,
    observedAtMs: 1,
    consistency: 'sequential-reads',
    selection: 'current',
    ancestry: [{ sessionId: 'child-1', conversationId: '20' }],
    goal: { status: 'unavailable', reason: 'test' },
    boundary: { status: 'unavailable', reason: 'test' },
    current: {
      status: 'available',
      value: {
        target: {
          operation,
          parentSessionId: 'sess-r22',
          conversationId: '20',
          taskId: '30',
          attemptId: 'att-1',
          inputRevision: 1,
        },
        task: {
          status: 'available',
          value: {
            taskId: '30',
            conversationId: '20',
            kind: 'pi.generation',
            nativeState: 'terminal',
            terminalOutcome: { status: 'completed' },
          },
        },
        cancellation: 'not-requested',
      },
    },
    tasks: [],
    unavailableTaskIds: [],
    recovery: { status: 'unavailable', reason: 'test' },
    usage: { status: 'unavailable', reason: 'test' },
  };
}

beforeEach(() => {
  __clearChainStreamState();
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
  });
  registerChapterReviewRuntimeHooks({
    clearResumeError: (sid) => useChapterReviewStore.getState().clearReviewResumeError(sid),
    clearEscalateFindings: () => {},
  });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: { path: '/proj-r22', projectId: 'p-r22', name: 'R22', type: 'novel' },
    agentSessionId: 'sess-r22',
    agentMessages: [],
    agentSessions: [],
    activeSessionRunning: false,
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    chainTimelineBySession: {},
    bgTasksByChildSession: {},
    interruptedWorkItems: [],
  } as never);
});

afterEach(() => {
  cleanup();
  __clearChainStreamState();
});

describe('Run 22 UI/runtime fixes', () => {
  it('rolls back stale downstream completedNodes on revise/Pass-2 loopback and authoritative shrink, preserving parallel extractors', () => {
    const store = create<{ chainRunBySession: Record<string, ChainRunState> }>(() => ({
      chainRunBySession: {},
    }));
    applyChainNodeDone(store, 'sess-r22', {
      runId: 'run-1',
      nodeId: 'brief-compiler-node',
      status: 'done',
    });
    applyChainNodeDone(store, 'sess-r22', {
      runId: 'run-1',
      nodeId: 'brief-reviewer-node',
      status: 'done',
    });
    expect(store.getState().chainRunBySession['sess-r22']?.completedNodes).toEqual([
      'brief-compiler-node',
      'brief-reviewer-node',
    ]);

    // Loopback via brief-compiler-node Pass 2 done without metadata clears downstream brief-reviewer-node.
    applyChainNodeDone(store, 'sess-r22', {
      runId: 'run-1',
      nodeId: 'brief-compiler-node',
      status: 'done',
    });
    expect(store.getState().chainRunBySession['sess-r22']?.completedNodes).toEqual([
      'brief-compiler-node',
    ]);
    expect(store.getState().chainRunBySession['sess-r22']?.completedNodeCount).toBe(1);
    expect(store.getState().chainRunBySession['sess-r22']?.currentNodeId).toBe(
      'brief-compiler-node',
    );

    // Authoritative metadata.completedNodes shrink wins on sentinel running frame.
    applyChainNodeDone(store, 'sess-r22', {
      runId: 'run-1',
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'running',
      metadata: { completedNodes: [], completedNodeCount: 0 },
    });
    expect(store.getState().chainRunBySession['sess-r22']?.completedNodes).toEqual([]);
    expect(store.getState().chainRunBySession['sess-r22']?.completedNodeCount).toBe(0);

    // Out-of-order parallel world extractors do not strip siblings on done or running/blocked re-emit.
    applyChainNodeDone(store, 'sess-r22', {
      runId: 'run-1',
      nodeId: 'world-extractor-cognitive',
      status: 'done',
    });
    applyChainNodeDone(store, 'sess-r22', {
      runId: 'run-1',
      nodeId: 'world-extractor-physical',
      status: 'done',
    });
    applyChainNodeDone(store, 'sess-r22', {
      runId: 'run-1',
      nodeId: 'world-extractor-physical',
      status: 'running',
    });
    applyChainNodeDone(store, 'sess-r22', {
      runId: 'run-1',
      nodeId: 'world-extractor-physical',
      status: 'blocked',
    });
    expect(store.getState().chainRunBySession['sess-r22']?.completedNodes).toEqual([
      'world-extractor-cognitive',
      'world-extractor-physical',
    ]);

    // Run boundary switch clears stale resumeError.
    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-r22': { code: 'error', message: 'old-run-error' },
      },
    });
    applyChainRunBoundary(store, 'sess-r22', 'run-2');
    expect(useChapterReviewStore.getState().reviewResumeErrorBySession['sess-r22']).toBeUndefined();
  });

  it('isolates ChainRunCard resumeError by runId so unrelated errors never overwrite a failed card', () => {
    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-r22': {
          code: 'error',
          message: 'FOREIGN_RUN_ERR',
          runId: 'run-other',
        } as { code: 'error'; message: string },
      },
    });
    const { container, rerender } = render(
      <ChainRunCard
        sessionId="sess-r22"
        run={makeRun({
          runId: 'run-old',
          status: 'error',
          errorMessage: 'REAL_OLD_ERR',
          completedNodes: ['brief-compiler-node'],
        })}
      />,
    );
    expect(container.textContent).toContain('REAL_OLD_ERR');
    expect(container.textContent).not.toContain('FOREIGN_RUN_ERR');

    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-r22': {
          code: 'error',
          message: 'MATCHING_RUN_ERR',
          runId: 'run-old',
        } as { code: 'error'; message: string },
      },
    });
    rerender(
      <ChainRunCard
        sessionId="sess-r22"
        run={makeRun({
          runId: 'run-old',
          status: 'error',
          errorMessage: 'REAL_OLD_ERR',
          completedNodes: ['brief-compiler-node'],
        })}
      />,
    );
    expect(container.textContent).toContain('MATCHING_RUN_ERR');
  });

  it('prioritizes fallbackStatus=running in WorkbenchTaskDetails over historical completed pi.generation task', () => {
    const view = makeTaskViewWithCompletedCurrent();
    const { rerender } = render(
      <FluentProvider theme={webLightTheme}>
        <WorkbenchTaskDetails
          locale="zh-CN"
          view={view}
          loading={false}
          failed={false}
          fallbackStatus="running"
          onRefresh={vi.fn()}
        />
      </FluentProvider>,
    );
    expect(screen.getByRole('button', { name: /运行中/ })).toBeInTheDocument();

    rerender(
      <FluentProvider theme={webLightTheme}>
        <WorkbenchTaskDetails
          locale="zh-CN"
          view={{
            ...view,
            selection: 'history',
            current: { status: 'unavailable', reason: 'test' },
          }}
          loading={false}
          failed={false}
          fallbackStatus="running"
          onRefresh={vi.fn()}
        />
      </FluentProvider>,
    );
    expect(screen.getByRole('button', { name: /历史/ })).toBeInTheDocument();
  });

  it('renders linear FluentIcon and descriptive title/aria-label on WorkbenchTaskCapsule', () => {
    useAppStore.setState({
      chainRunBySession: {
        'sess-r22': makeRun({
          status: 'running',
          completedNodes: ['brief-compiler-node'],
          currentNodeId: 'brief-reviewer-node',
        }),
      },
    } as never);
    const { container } = render(
      <FluentProvider theme={webLightTheme}>
        <WorkbenchTaskCapsule locale="zh-CN" onInspectChild={vi.fn()} onShowAll={vi.fn()} />
      </FluentProvider>,
    );
    const trigger = container.querySelector('.wb-task-capsule') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger?.querySelector('.wb-task-capsule-icon.closure-fui-icon')).not.toBeNull();
    expect(trigger?.getAttribute('title')).toBeTruthy();
    expect(trigger?.getAttribute('title')).toBe(trigger?.getAttribute('aria-label'));
  });
});
