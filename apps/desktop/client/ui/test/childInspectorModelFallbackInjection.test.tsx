import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChainModelFallback, ChainModelHistory } from '@closure/shared-contracts';

const bridge = vi.hoisted(() => {
  const mocks = {
    agent: {
      listAgentSessions: vi.fn(),
      getAgentSession: vi.fn(),
      readAgentNativeHistory: vi.fn(),
    },
  };
  Object.defineProperty(window, 'closureDesktop', {
    value: mocks,
    configurable: true,
    writable: true,
  });
  return mocks;
});

vi.mock('../src/features/agent-panel/WorkbenchTaskDetails', () => ({
  WorkbenchTaskDetails: (props: { modelFallbacks?: readonly ChainModelFallback[] }) => (
    <div
      data-testid="captured-task-details"
      data-fallbacks={JSON.stringify(props.modelFallbacks ?? null)}
    />
  ),
}));
vi.mock('../src/features/agent-panel/useWorkbenchTaskView', () => ({
  useWorkbenchTaskView: () => ({ view: undefined, loading: false, failed: false }),
}));

import { ChildInspector } from '../src/features/agent-panel/ChildInspector';
import { useAppStore } from '../src/shared/store/appStore';

const PROJECT = '/workbench-inspector-fallback-fixture';
const PARENT = 'leader-1';
const initialStore = useAppStore.getState();

const fallbackA: ChainModelFallback = {
  runId: 'run-1',
  nodeId: 'draft-writer-agent',
  role: 'writer',
  from: { keyId: 'key_cloud', modelId: 'gpt-x' },
  to: { keyId: 'key_local', modelId: 'qwen' },
  reason: 'quota: HTTP 429',
  attempt: 1,
};
const fallbackB: ChainModelFallback = {
  runId: 'run-2',
  nodeId: 'review',
  role: 'reviewer',
  phase: 'review',
  from: { keyId: 'key_cloud', modelId: 'gpt-x' },
  to: { keyId: 'key_local', modelId: 'qwen' },
  reason: 'safety:enhanced-safety-refusal',
  attempt: 2,
};
function history(runId: string, modelFallbacks: ChainModelFallback[]): ChainModelHistory {
  return {
    projectPath: PROJECT,
    sessionId: 'child-a',
    runId,
    status: 'completed',
    modelSelections: [],
    modelFallbacks,
  };
}

beforeEach(() => {
  bridge.agent.listAgentSessions.mockReset().mockResolvedValue({ sessions: [] });
  bridge.agent.getAgentSession.mockReset().mockResolvedValue({
    id: 'child-a',
    status: 'completed',
    sessionRole: 'child',
    parentId: PARENT,
    messages: [{ id: 'm1', role: 'assistant', content: 'Child output', createdAt: 1 }],
  });
  bridge.agent.readAgentNativeHistory
    .mockReset()
    .mockResolvedValue({ status: 'error', error: 'unavailable' });
  useAppStore.setState({ ...initialStore, currentProject: { path: PROJECT } } as Partial<
    typeof initialStore
  >);
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: PARENT,
    agentMessages: [],
    bgTasksByChildSession: {},
  } as Partial<typeof initialStore>);
});

afterEach(() => {
  cleanup();
  useAppStore.setState(initialStore, true);
});

describe('ChildInspector 注入当前会话 chainModelHistory.modelFallbacks', () => {
  it('展平所选子会话的 chainModelHistory.modelFallbacks 并透传（含 native 历史失败路径）', async () => {
    bridge.agent.getAgentSession.mockResolvedValue({
      id: 'child-a',
      status: 'completed',
      sessionRole: 'child',
      parentId: PARENT,
      messages: [{ id: 'm1', role: 'assistant', content: 'Child output', createdAt: 1 }],
      chainModelHistory: [history('run-1', [fallbackA]), history('run-2', [fallbackB])],
    });
    render(
      <ChildInspector
        projectPath={PROJECT}
        parentSessionId={PARENT}
        selectedId="child-a"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const captured = screen.getByTestId('captured-task-details');
    await waitFor(() =>
      expect(JSON.parse(captured.getAttribute('data-fallbacks') ?? 'null')).toEqual([
        fallbackA,
        fallbackB,
      ]),
    );
    expect(await screen.findByText('Child output')).toBeInTheDocument();
    expect(JSON.parse(captured.getAttribute('data-fallbacks') ?? 'null')).toEqual([
      fallbackA,
      fallbackB,
    ]);
  });

  it('历史会话没有 chainModelHistory 时传 undefined，不伪造回退记录', async () => {
    render(
      <ChildInspector
        projectPath={PROJECT}
        parentSessionId={PARENT}
        selectedId="child-a"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const captured = screen.getByTestId('captured-task-details');
    await screen.findByText('Child output');
    expect(captured.getAttribute('data-fallbacks')).toBe('null');
  });

  it('reads chain history from the parent session and keeps only the child role run', async () => {
    const writerOld: ChainModelFallback = { ...fallbackA, runId: 'run-old' };
    const writerNew: ChainModelFallback = { ...fallbackA, runId: 'run-new', attempt: 2 };
    const reviewerNew: ChainModelFallback = { ...fallbackB, runId: 'run-new' };
    bridge.agent.listAgentSessions.mockResolvedValue({
      sessions: [
        {
          id: 'child-a',
          projectPath: PROJECT,
          sessionRole: 'child',
          parentId: PARENT,
          agentName: 'writer',
          title: 'Writer',
          updatedAt: 2_000,
        },
      ],
    });
    bridge.agent.getAgentSession.mockImplementation(async (id: string) =>
      id === PARENT
        ? {
            id: PARENT,
            status: 'completed',
            messages: [],
            chainModelHistory: [
              { ...history('run-old', [writerOld]), sessionId: PARENT, updatedAt: 100 },
              {
                ...history('run-new', [writerNew, reviewerNew]),
                sessionId: PARENT,
                updatedAt: 1_990,
              },
            ],
          }
        : {
            id: 'child-a',
            status: 'completed',
            sessionRole: 'child',
            parentId: PARENT,
            messages: [{ id: 'm1', role: 'assistant', content: 'Child output', createdAt: 1 }],
          },
    );
    render(
      <ChildInspector
        projectPath={PROJECT}
        parentSessionId={PARENT}
        selectedId="child-a"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const captured = screen.getByTestId('captured-task-details');
    await screen.findByText('Child output');
    await waitFor(() =>
      expect(JSON.parse(captured.getAttribute('data-fallbacks') ?? 'null')).toEqual([writerNew]),
    );
    expect(bridge.agent.getAgentSession).toHaveBeenCalledWith(PARENT, PROJECT);
  });
});
