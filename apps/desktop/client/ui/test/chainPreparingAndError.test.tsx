import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { ChainOutcome } from '../src/features/writing/ChainOutcome';
import { WritingPage } from '../src/features/writing/WritingPage';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';
import { useAppStore } from '../src/shared/store/appStore';
import {
  __clearChainStreamState,
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';
import {
  __clearChainTimelineState,
  finalizeChainTimeline,
} from '../src/shared/store/chainTimeline';

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

const CHAPTERS = [
  {
    id: 'ch-1',
    title: '第一章',
    sortOrder: 0,
    status: 'draft',
    sections: [{ id: 'sec-1', sortOrder: 0, contentFile: 'chapters/ch1.md' }],
  },
];

function makeRun(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-prep',
    status: 'running',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: 100,
    ...over,
  };
}

function seedProject() {
  useAppStore.setState({
    currentProject: { projectId: 'p-prep', name: 'Prep', path: '/proj-prep', type: 'novel' },
    resolvedLocale: 'zh-CN',
  } as never);
  useAppStore.setState({
    agentSessionId: 'sess-prep',
    agentRunStates: {},
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    chainTimelineBySession: {},
    novelChapters: CHAPTERS,
    writingView: 'run',
  } as never);
}

function dispatch(event: Omit<AgentStreamWireEvent, 'sessionId' | 'projectPath'>) {
  handleAgentStreamEvent(useAppStore, {
    ...event,
    sessionId: 'sess-prep',
    projectPath: '/proj-prep',
  } as AgentStreamWireEvent);
}

beforeEach(() => {
  localStorage.clear();
  __clearChainStreamState();
  __clearChainTimelineState();
  __clearAgentEventTracks();
  (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
    fs: { readFile: vi.fn(async () => '# 第一章\n') },
  };
  seedProject();
});

afterEach(() => {
  cleanup();
  __clearChainStreamState();
  __clearChainTimelineState();
  __clearAgentEventTracks();
  useAppStore.setState({
    currentProject: null,
    agentSessionId: null,
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    chainTimelineBySession: {},
    escalateFindingsBySession: {},
    reviewResumeErrorBySession: {},
    novelChapters: [],
  } as never);
});

describe('chain preparing sentinel and pre-DAG terminal error observability', () => {
  it('handles preparing sentinel without finalizing, clears preparingLabel on node event, and persists terminal errorMessage with 0 entries', () => {
    dispatch({
      type: 'chain-node-done',
      data: {
        runId: 'run-fail-0',
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: 'error',
        error: '  model admission denied before start  ',
      },
    });
    expect(useAppStore.getState().chainRunBySession['sess-prep']).toMatchObject({
      status: 'error',
      errorMessage: 'model admission denied before start',
      preparingLabel: undefined,
    });
    expect(useAppStore.getState().chainTimelineBySession['sess-prep']).toMatchObject({
      runEnded: true,
      errorMessage: 'model admission denied before start',
    });

    dispatch({
      type: 'chain-node-done',
      data: {
        runId: 'run-prep-1',
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: 'running',
        phaseLabel: 'prewrite-consultation',
      },
    });
    expect(useAppStore.getState().agentRunStates['sess-prep']?.phase).toBe('running');
    expect(useAppStore.getState().chainRunBySession['sess-prep']).toMatchObject({
      status: 'running',
      preparingLabel: 'prewrite-consultation',
      errorMessage: undefined,
      completedNodes: [],
      currentNodeId: null,
      errorNodeId: null,
      streaming: false,
    });
    expect(useAppStore.getState().chainTimelineBySession['sess-prep']).toMatchObject({
      runEnded: false,
      preparingLabel: 'prewrite-consultation',
      entries: [],
    });

    dispatch({
      type: 'chain-node-done',
      data: { runId: 'run-prep-1', nodeId: 'brief-compiler-node', status: 'done' },
    });
    expect(useAppStore.getState().chainRunBySession['sess-prep']?.preparingLabel).toBeUndefined();
    expect(useAppStore.getState().chainRunBySession['sess-prep']?.completedNodes).toEqual([
      'brief-compiler-node',
    ]);
  });

  it('ChainRunCard shows localized preparing/no-node failure/stop labels and renders run.errorMessage', () => {
    const { container, rerender } = render(
      <ChainRunCard run={makeRun({ status: 'error', errorMessage: '模型连接暂时不可用' })} />,
      { wrapper },
    );
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
      '写章未能启动',
    );
    expect(container.querySelector('.chain-run-card-feedback')?.textContent).toContain(
      '模型连接暂时不可用',
    );

    rerender(<ChainRunCard run={makeRun({ status: 'aborted' })} />);
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
      '写章已停止',
    );

    rerender(
      <ChainRunCard
        run={makeRun({ status: 'running', preparingLabel: 'prewrite-consultation' })}
      />,
    );
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
      '正在做开写前资料核查与推演…',
    );
  });

  it('ChainOutcome surfaces run.errorMessage and timeline.errorMessage for 0/23 pre-DAG failures', () => {
    const failedRun = makeRun({ status: 'error', errorMessage: 'Harness is closed' });
    const { container, rerender } = render(
      <ChainOutcome
        sessionId="sess-prep"
        run={failedRun}
        timeline={{ sessionId: 'sess-prep', entries: [], runEnded: true, updatedAt: 1 }}
      />,
      { wrapper },
    );
    expect(container.textContent).toContain('写章在第一步开始前就停了下来');
    expect(container.textContent).not.toContain('失败节点未知');
    expect(container.textContent).toContain('模型连接通道已关闭');

    rerender(
      <ChainOutcome
        sessionId="sess-prep"
        run={makeRun({ status: 'error' })}
        timeline={{
          sessionId: 'sess-prep',
          entries: [],
          errorMessage: 'read-context-chapter-unresolved',
          runEnded: true,
          updatedAt: 2,
        }}
      />,
    );
    expect(container.textContent).toContain('未能关联到目标章节文件');
  });

  it('WritingPage renders ChainOutcome above ChainTimelineFeed on error and displays preparing banner while running', () => {
    useAppStore.setState({
      chainRunBySession: {
        'sess-prep': makeRun({ status: 'error', errorMessage: '模型连接暂时不可用' }),
      },
      chainRunAnchorByProject: { '/proj-prep': 'sess-prep' },
      chainTimelineBySession: {
        'sess-prep': { sessionId: 'sess-prep', entries: [], runEnded: true, updatedAt: 10 },
      },
    } as never);
    const { container, rerender } = render(<WritingPage />, { wrapper });
    const outcome = container.querySelector('[data-outcome-kind="error"]') as HTMLElement;
    const timeline = container.querySelector('[data-writing-timeline]') as HTMLElement;
    expect(outcome).not.toBeNull();
    expect(timeline).not.toBeNull();
    expect(
      outcome.compareDocumentPosition(timeline) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    useAppStore.setState({
      chainRunBySession: {
        'sess-prep': makeRun({ status: 'running', preparingLabel: 'prewrite-consultation' }),
      },
    } as never);
    rerender(<WritingPage />);
    expect(
      container.querySelector('[data-testid="writing-chain-preparing-banner"]'),
    ).not.toBeNull();
    expect(container.querySelector('.writing-empty')).toBeNull();
  });

  it('preserves timeline entries, errorMessage, and session findings on duplicate terminal sentinel, and clears preparingLabel on finalize', () => {
    dispatch({
      type: 'chain-node-done',
      data: {
        runId: 'run-dup-1',
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: 'running',
        phaseLabel: 'prewrite-consultation',
      },
    });
    dispatch({
      type: 'chain-node-artifact',
      data: {
        runId: 'run-dup-1',
        nodeId: 'brief-compiler-node',
        role: 'brief',
        seq: 1,
        summary: { kind: 'line', line: 'brief ok' },
      },
    });
    dispatch({
      type: 'chain-node-done',
      data: { runId: 'run-dup-1', nodeId: 'brief-compiler-node', status: 'done' },
    });
    dispatch({
      type: 'chain-node-done',
      data: { runId: 'run-dup-1', nodeId: 'draft-writer-agent', status: 'done' },
    });
    const findingsEntry = { source: 'reader-audit' as const, route: 'escalate', items: [], at: 1 };
    const resumeErr = { message: 'resume failed', at: 1 };
    useAppStore.setState({
      escalateFindingsBySession: { 'sess-prep': findingsEntry },
      reviewResumeErrorBySession: { 'sess-prep': resumeErr },
    } as never);

    // Sentinel #1 from chapterChainRuntime carries the failure reason
    dispatch({
      type: 'chain-node-done',
      data: {
        runId: 'run-dup-1',
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: 'error',
        error: 'Boom',
      },
    });
    // Duplicate sentinel #2 from write-chapter / closureChainIpc without error field
    dispatch({
      type: 'chain-node-done',
      data: {
        runId: 'run-dup-1',
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: 'error',
      },
    });

    const state = useAppStore.getState();
    const timeline = state.chainTimelineBySession['sess-prep'];
    expect(timeline?.entries.map((e) => e.nodeId)).toEqual([
      'brief-compiler-node',
      'draft-writer-agent',
    ]);
    expect(timeline?.entries[0]?.summary).toEqual({ kind: 'line', line: 'brief ok' });
    expect(timeline?.errorMessage).toBe('Boom');
    expect(timeline?.preparingLabel).toBeUndefined();
    expect(timeline?.runEnded).toBe(true);
    expect(state.escalateFindingsBySession['sess-prep']).toEqual(findingsEntry);
    expect(state.reviewResumeErrorBySession['sess-prep']).toEqual(resumeErr);
    expect(state.chainRunBySession['sess-prep']?.errorMessage).toBe('Boom');
    expect(state.chainRunBySession['sess-prep']?.status).toBe('error');

    // finalizeChainTimeline fallback clears leftover preparingLabel when no terminal sentinel arrives
    dispatch({
      type: 'chain-node-done',
      data: {
        runId: 'run-fin-2',
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: 'running',
        phaseLabel: 'prewrite-consultation',
      },
    });
    expect(useAppStore.getState().chainTimelineBySession['sess-prep']?.preparingLabel).toBe(
      'prewrite-consultation',
    );
    finalizeChainTimeline(useAppStore, 'sess-prep');
    expect(
      useAppStore.getState().chainTimelineBySession['sess-prep']?.preparingLabel,
    ).toBeUndefined();
    expect(useAppStore.getState().chainTimelineBySession['sess-prep']?.runEnded).toBe(true);
  });

  it('displays localized sub-phase labels for all 4 prewrite preparingLabel values and preserves label across pre-DAG tool/reasoning events', () => {
    const cases: Array<[string, string]> = [
      ['prewrite-consultation', '正在做开写前资料核查与推演…'],
      ['prewrite-director', '正在统筹开写前核查安排…'],
      ['prewrite-research', '正在核对前文细节与设定依据…'],
      ['prewrite-council', '正在汇总多方推演与冲突校验…'],
    ];
    for (const [phaseLabel, expectedText] of cases) {
      dispatch({
        type: 'chain-node-done',
        data: {
          runId: `run-${phaseLabel}`,
          nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
          status: 'running',
          phaseLabel,
        },
      });
      dispatch({
        type: 'chain-tool',
        data: {
          runId: `run-${phaseLabel}`,
          nodeId: phaseLabel,
          toolName: 'recall_story',
          inputSummary: 'check canon',
          status: 'ok',
        },
      });
      expect(useAppStore.getState().chainTimelineBySession['sess-prep']?.preparingLabel).toBe(
        phaseLabel,
      );

      const { container, unmount } = render(
        <ChainRunCard run={makeRun({ status: 'running', preparingLabel: phaseLabel })} />,
        { wrapper },
      );
      expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
        expectedText,
      );
      expect(container.querySelector('.chain-run-card-summary')?.textContent).toContain(
        expectedText,
      );
      unmount();

      useAppStore.setState({
        chainRunBySession: {
          'sess-prep': makeRun({ status: 'running', preparingLabel: phaseLabel }),
        },
        chainRunAnchorByProject: { '/proj-prep': 'sess-prep' },
      } as never);
      const wp = render(<WritingPage />, { wrapper });
      expect(
        wp.container.querySelector('[data-testid="writing-chain-preparing-banner"]')?.textContent,
      ).toContain(expectedText);
      wp.unmount();
    }
  });
});
