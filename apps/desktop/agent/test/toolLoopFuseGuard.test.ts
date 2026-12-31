import { describe, expect, it, vi } from 'vitest';
import { runChain } from '../src/runtime/chainRunner';
import { ChainAbortedError, type ChainNodeDef, type RunChainDeps } from '../src/contracts/run';
import type { SessionState } from '../src/types';

function makeDeps(sessionId: string, projectPath: string, signal: AbortSignal): RunChainDeps {
  const sessionContext: SessionState = {
    id: sessionId,
    agentName: 'test',
    projectPath,
    status: 'idle',
    messages: [],
    children: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  return {
    generate: vi.fn(async () => ({ content: '', finishReason: 'stop' })),
    sessionContext,
    signal,
  };
}

function makeStep(id: string, stateKey: string, run: () => Promise<unknown>): ChainNodeDef {
  return {
    id,
    node: {
      contract: {
        nodeId: id,
        displayName: id,
        inputSchemaName: `${id}_in`,
        outputSchemaName: `${id}_out`,
        requiredArtifactKeys: [],
        producedArtifactKeys: [stateKey],
        sideEffects: [],
      },
      async run() {
        return { stateKey, artifact: await run() };
      },
    },
  };
}

describe('tool-loop fuse and concurrent chain abort isolation', () => {
  it('fails closed on round-budget fuse error artifact without running downstream nodes', async () => {
    const downstream = vi.fn(async () => ({ text: 'should-not-run' }));
    const snapshot = await runChain(
      {
        chain: [
          makeStep('writer', 'draft.initial', async () => ({
            error: true,
            code: 'tool_loop_fuse',
            message: 'turn-round-budget-exceeded:maxRounds=50',
          })),
          makeStep('review', 'review.final', downstream),
        ],
        initialArtifacts: {},
        requirement: 'ep1',
      },
      makeDeps('sess-fuse', '/proj/fuse', new AbortController().signal),
    );
    expect(snapshot.status).toBe('error');
    expect(downstream).not.toHaveBeenCalled();
  });

  it('isolates AbortController cancellation between two concurrent chains', async () => {
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const chainA: ChainNodeDef[] = [
      makeStep('step-a1', 'draft.a1', async () => {
        controllerA.abort();
        return { ok: true };
      }),
      makeStep('step-a2', 'draft.a2', async () => ({ ok: true })),
    ];
    const chainB: ChainNodeDef[] = [
      makeStep('step-b1', 'draft.b1', async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { title: 'B-done' };
      }),
    ];

    const [resA, resB] = await Promise.allSettled([
      runChain(
        { chain: chainA, initialArtifacts: {}, requirement: 'ep1' },
        makeDeps('sess-a', '/proj/a', controllerA.signal),
      ),
      runChain(
        { chain: chainB, initialArtifacts: {}, requirement: 'ep2' },
        makeDeps('sess-b', '/proj/b', controllerB.signal),
      ),
    ]);

    expect(resA.status).toBe('rejected');
    if (resA.status === 'rejected') expect(resA.reason).toBeInstanceOf(ChainAbortedError);
    expect(resB.status).toBe('fulfilled');
    if (resB.status === 'fulfilled') {
      expect(resB.value.status).toBe('completed');
      expect(resB.value.artifacts['draft.b1']).toEqual({ title: 'B-done' });
    }
  });
});
