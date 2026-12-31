import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import {
  __clearChainStreamState,
  applyChainDelta,
  applyChainNodeDone,
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainBufferState,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';

const useTestStore = create<ChainBufferState>()(() => ({
  chainRunBySession: {},
}));

function run(sid = 'sess-a'): ChainRunState | undefined {
  return useTestStore.getState().chainRunBySession[sid];
}

function reasoningDelta(
  over: Partial<{ nodeId: string; messageId: string; delta: string; seq: number }> = {},
) {
  return {
    nodeId: over.nodeId ?? 'brief-reviewer-node',
    role: 'brief-reviewer-agent',
    messageId: over.messageId ?? 'rm1',
    delta: over.delta ?? '',
    seq: over.seq ?? 0,
    channel: 'reasoning' as const,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  __clearChainStreamState();
  useTestStore.setState({ chainRunBySession: {} });
});

afterEach(() => {
  __clearChainStreamState();
  vi.useRealTimers();
});

describe('Chain stream buffer — preparingLabel preserved before first real DAG node', () => {
  it('keeps preparingLabel intact on reasoning deltas before any real DAG node starts and clears on node done', () => {
    applyChainNodeDone(useTestStore, 'sess-a', {
      runId: 'run-prewrite-25',
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'running',
      phaseLabel: 'prewrite-director',
    });
    expect(run()?.preparingLabel).toBe('prewrite-director');
    expect(run()?.currentNodeId).toBeNull();

    // Reasoning event from child consultation before any DAG node starts
    applyChainDelta(
      useTestStore,
      'sess-a',
      reasoningDelta({ nodeId: 'prewrite-research', delta: 'checking canon...' }),
    );
    vi.advanceTimersByTime(250);
    expect(run()?.preparingLabel).toBe('prewrite-director');
    expect(run()?.currentNodeId).toBeNull();
    expect(run()?.reasoningPreview).toContain('checking canon');

    // Advancing preparing sub-phase updates label cleanly
    applyChainNodeDone(useTestStore, 'sess-a', {
      runId: 'run-prewrite-25',
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'running',
      phaseLabel: 'prewrite-council',
    });
    expect(run()?.preparingLabel).toBe('prewrite-council');

    // First real DAG node clears preparingLabel
    applyChainNodeDone(useTestStore, 'sess-a', {
      runId: 'run-prewrite-25',
      nodeId: 'brief-compiler-node',
      status: 'done',
    });
    expect(run()?.preparingLabel).toBeUndefined();
    expect(run()?.currentNodeId).toBe('brief-compiler-node');
  });
});
