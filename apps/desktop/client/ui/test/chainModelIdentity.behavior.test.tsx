/** A historical chain must keep its selected route when Settings changes the current writing assignments. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';

vi.hoisted(() => {
  (window as any).closureDesktop = {};
});

import { useAppStore } from '../src/shared/store/appStore';
import { ChainRunMetaBar } from '../src/features/writing/ChainTimeline';
import { modelChipView } from '../src/features/writing/chainTimelineView';
import {
  __clearChainStreamState,
  applyChainDelta,
  applyChainModelFallback,
  applyChainNodeDone,
  type ChainModelSelectedData,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';
import { __clearAgentEventTracks, handleAgentStreamEvent } from '../src/shared/store/agentEvents';

const config = (modelId: 'haiku' | 'gpt-sol'): ModelConfig =>
  ({
    keys: [
      {
        id: 'claude',
        name: 'Claude CLI',
        protocol: 'claude-code-cli',
        models: [{ id: 'haiku', alias: 'Haiku', enabled: true }],
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        protocol: 'codex-cli',
        models: [{ id: 'gpt-sol', alias: 'Sol', enabled: true }],
      },
    ],
    taskModels: { 'writer-draft': { keyId: modelId === 'haiku' ? 'claude' : 'codex', modelId } },
  }) as ModelConfig;
const runOf = (patch: Partial<ChainRunState> = {}): ChainRunState => ({
  sessionId: 'historical-chain',
  status: 'completed',
  completedNodes: [],
  currentNodeId: 'draft-writer-agent',
  errorNodeId: null,
  streamNodeId: null,
  streamRole: null,
  streamPhase: null,
  streamText: '',
  streaming: false,
  updatedAt: 1000,
  ...patch,
});

function ModelProbe({ run }: { run: ChainRunState }) {
  return (
    <ChainRunMetaBar
      run={run}
      timeline={undefined}
      chapterTitle="Fixture"
      modelChip={modelChipView(run)}
      now={1000}
    />
  );
}

const sid = 'historical-chain';
const primary: ChainModelSelectedData = {
  runId: 'run-1',
  nodeId: 'draft-writer-agent',
  role: 'writer-draft',
  phase: 'writing',
  modelRef: { keyId: 'claude', modelId: 'haiku' },
  source: 'native-frozen-selection',
};
function selected(
  data: ChainModelSelectedData = primary,
  extra: { projectPath?: string; sessionId?: string; sessionRole?: 'child' } = {},
) {
  handleAgentStreamEvent(useAppStore, {
    type: 'chain-model-selected',
    sessionId: sid,
    projectPath: '/project-a',
    data,
    ...extra,
  });
}
function currentRun() {
  return useAppStore.getState().chainRunBySession[sid];
}
function finish(status: string = 'completed') {
  applyChainNodeDone(useAppStore, sid, { runId: primary.runId, nodeId: '__chain_run__', status });
}

beforeEach(() => {
  __clearAgentEventTracks();
  __clearChainStreamState();
  useAppStore.setState({
    resolvedLocale: 'en-US',
    modelConfig: config('haiku'),
    currentProject: { path: '/project-a' } as any,
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    agentRunStates: {},
  });
});
afterEach(() => {
  cleanup();
  __clearChainStreamState();
});

describe('chain model identity uses actual historical facts', () => {
  it.each(['completed', 'error', 'aborted'] as const)(
    'does not relabel an old %s chain from current Settings',
    (status) => {
      expect(modelChipView(runOf({ status }))).toEqual({
        name: null,
        fallbackFrom: null,
        reason: null,
      });
    },
  );

  it('shows unknown for unqualified old data after a Settings change and component remount', () => {
    const run = runOf();
    const view = render(<ModelProbe run={run} />);
    act(() => {
      useAppStore.setState({ modelConfig: config('gpt-sol') });
    });
    expect(screen.queryByText('Sol')).toBeNull();
    expect(screen.getByText('Model unknown')).toBeInTheDocument();
    view.unmount();
    render(<ModelProbe run={run} />);
    expect(screen.queryByText('Sol')).toBeNull();
    expect(screen.getByText('Model unknown')).toBeInTheDocument();
  });
});

describe('requested writing route is captured from the real event consumer', () => {
  it.each(['completed', 'error', 'aborted'] as const)(
    'keeps the selected route after %s and Settings changes',
    (status) => {
      selected();
      finish(status);
      const terminalAt = currentRun().updatedAt;
      useAppStore.setState({ modelConfig: config('gpt-sol') });
      selected(); // same-route metadata replay must preserve its original label and terminal clock
      expect(currentRun().status).toBe(status);
      expect(currentRun().updatedAt).toBe(terminalAt);
      expect(modelChipView(currentRun())).toEqual({
        name: 'Haiku',
        fallbackFrom: null,
        reason: null,
      });
    },
  );

  it('renders a known historical route across Settings changes, remount and alias edits', () => {
    selected();
    finish();
    const run = currentRun();
    const view = render(<ModelProbe run={run} />);
    expect(screen.getByText('Requested model: Haiku')).toBeInTheDocument();
    act(() => {
      const changed = config('gpt-sol');
      changed.keys[0].models[0].alias = 'Renamed current alias';
      useAppStore.setState({ modelConfig: changed });
    });
    view.unmount();
    render(<ModelProbe run={currentRun()} />);
    expect(screen.getByText('Requested model: Haiku')).toBeInTheDocument();
    expect(screen.queryByText(/Sol|Renamed current alias/)).toBeNull();
  });

  it.each(['before', 'after'] as const)(
    'joins a fallback %s the actual target selection without making the fallback itself a selection',
    (order) => {
      selected();
      const next = { ...primary, modelRef: { keyId: 'codex', modelId: 'gpt-sol' } };
      const fallback = () =>
        handleAgentStreamEvent(useAppStore, {
          type: 'model-fallback',
          sessionId: sid,
          projectPath: '/project-a',
          data: {
            runId: primary.runId,
            nodeId: primary.nodeId,
            role: primary.role,
            phase: primary.phase,
            from: primary.modelRef,
            to: next.modelRef,
            reason: 'timeout: no response',
            attempt: 1,
          },
        });
      if (order === 'before') {
        fallback();
        expect(modelChipView(currentRun())?.name).toBe('Haiku');
        selected(next);
      } else {
        selected(next);
        fallback();
      }
      finish();
      useAppStore.setState({ modelConfig: { keys: [] } as any });
      expect(modelChipView(currentRun())).toEqual({
        name: 'Sol',
        fallbackFrom: 'Haiku',
        reason: 'timeout: no response',
      });
    },
  );

  it('retains an exact scoped fallback arriving before the first selection, while identity stays unknown until target selection', () => {
    applyChainModelFallback(
      useAppStore,
      sid,
      {
        runId: primary.runId,
        nodeId: primary.nodeId,
        role: primary.role,
        phase: primary.phase,
        from: { keyId: 'codex', modelId: 'gpt-sol' },
        to: primary.modelRef,
        reason: 'network: retry',
      },
      'Sol',
    );
    expect(modelChipView(currentRun())?.name).toBeNull();
    selected();
    finish();
    expect(modelChipView(currentRun())).toEqual({
      name: 'Haiku',
      fallbackFrom: 'Sol',
      reason: 'network: retry',
    });
    const at = currentRun().updatedAt;
    applyChainModelFallback(
      useAppStore,
      sid,
      {
        runId: primary.runId,
        nodeId: primary.nodeId,
        role: primary.role,
        phase: primary.phase,
        from: { keyId: 'codex', modelId: 'gpt-sol' },
        to: primary.modelRef,
        reason: 'network: retry',
      },
      'Sol',
    );
    expect(currentRun().status).toBe('completed');
    expect(currentRun().updatedAt).toBe(at);
  });

  it('rejects unqualified, child and other-project facts; reviewer/selfcheck facts cannot relabel the writer', () => {
    selected();
    selected({
      ...primary,
      role: 'writer-selfcheck',
      phase: 'verification',
      modelRef: { keyId: 'codex', modelId: 'gpt-sol' },
    });
    selected({
      ...primary,
      nodeId: 'multi-review-agent',
      role: 'writer-draft',
      modelRef: { keyId: 'codex', modelId: 'gpt-sol' },
    });
    selected(
      { ...primary, modelRef: { keyId: 'codex', modelId: 'gpt-sol' } },
      { sessionRole: 'child' },
    );
    selected(
      { ...primary, modelRef: { keyId: 'codex', modelId: 'gpt-sol' } },
      { projectPath: '/project-b' },
    );
    selected({ ...primary, source: 'current-settings' } as any);
    selected({ ...primary, modelRef: { keyId: '', modelId: '' } });
    expect(modelChipView(currentRun())?.name).toBe('Haiku');
    expect(currentRun().modelSelections).toHaveLength(3);
    handleAgentStreamEvent(useAppStore, {
      type: 'model-fallback',
      sessionId: sid,
      projectPath: '/project-b',
      data: {
        runId: primary.runId,
        nodeId: primary.nodeId,
        role: primary.role,
        phase: primary.phase,
        from: { keyId: 'codex', modelId: 'gpt-sol' },
        to: primary.modelRef,
        reason: 'foreign fallback',
        attempt: 1,
      },
    });
    handleAgentStreamEvent(useAppStore, {
      type: 'chain-node-done',
      sessionId: sid,
      projectPath: '/project-b',
      data: {
        runId: 'foreign-run',
        nodeId: '__chain_run__',
        status: 'completed',
      },
    });
    expect(modelChipView(currentRun())).toEqual({
      name: 'Haiku',
      fallbackFrom: null,
      reason: null,
    });

    selected(
      { ...primary, modelRef: { keyId: 'codex', modelId: 'gpt-sol' } },
      { sessionId: 'other-project-chain', projectPath: '/project-b' },
    );
    expect(modelChipView(currentRun())?.name).toBe('Haiku');
    expect(useAppStore.getState().chainRunAnchorByProject['/project-a']).toBe(sid);
  });

  it('retires a prior run before a new run fails without a writing selection', () => {
    selected();
    finish();
    applyChainDelta(useAppStore, sid, {
      runId: 'run-2',
      nodeId: 'brief-compiler-node',
      role: 'planner',
      messageId: 'early',
      seq: 0,
      delta: 'plan',
    });
    applyChainNodeDone(useAppStore, sid, {
      runId: 'run-2',
      nodeId: '__chain_run__',
      status: 'error',
    });
    expect(modelChipView(currentRun())).toEqual({ name: null, fallbackFrom: null, reason: null });
    expect(currentRun().modelSelections).toBeUndefined();
  });

  it.each(['chain-delta', 'chain-node-done', 'chain-node-artifact', 'chain-tool'] as const)(
    'clears prior writer identity when the actual %s wire starts a new run',
    (type) => {
      selected();
      finish();
      const base = { runId: 'run-2', nodeId: 'brief-compiler-node', role: 'planner' };
      const data =
        type === 'chain-delta'
          ? { ...base, messageId: 'new-plan', seq: 0, delta: 'plan' }
          : type === 'chain-node-done'
            ? { ...base, status: 'done' }
            : type === 'chain-node-artifact'
              ? { ...base, seq: 0, summary: { kind: 'line', line: 'new planning output' } }
              : { ...base, toolName: 'research', inputSummary: 'new planning query', status: 'ok' };
      handleAgentStreamEvent(useAppStore, {
        type,
        sessionId: sid,
        projectPath: '/project-a',
        data,
      } as any);
      expect(currentRun().runId).toBe('run-2');
      expect(modelChipView(currentRun())?.name).toBeNull();
    },
  );

  it('uses the exact key/model identifier if that selected route has no known friendly label', () => {
    useAppStore.setState({ modelConfig: { keys: [] } as any });
    selected();
    expect(modelChipView(currentRun())?.name).toBe('claude / haiku');
  });
});
