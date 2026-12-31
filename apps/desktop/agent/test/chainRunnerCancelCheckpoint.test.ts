import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHook } from 'node:async_hooks';
import { runChain } from '../src/runtime/chainRunner';
import {
  ChainAbortedError,
  type ChainNodeDef,
  type RunChainOptions,
  type RunSnapshot,
} from '../src/contracts/run';

afterEach(() => {
  vi.useRealTimers();
});
function chain(cancelledNode: () => Promise<unknown>) {
  const effects = vi.fn(async () => ({ stateKey: 'effect', artifact: 'must not happen' }));
  const nodes: ChainNodeDef[] = [
    {
      id: 'plan',
      checkpointStage: 'brief',
      node: {
        contract: null,
        run: async () => ({ stateKey: 'original-plan', artifact: { goal: 'unchanged' } }),
      },
    },
    {
      id: 'interrupted',
      node: {
        contract: null,
        run: async () => ({ stateKey: 'interrupted-output', artifact: await cancelledNode() }),
      },
    },
    { id: 'effect', node: { contract: null, run: effects } },
  ];
  return { nodes, effects };
}
function deps(signal: AbortSignal) {
  return {
    signal,
    generate: async () => {
      throw new Error('no model in cancellation controls');
    },
    sessionContext: {
      id: 'owned-parent',
      projectPath: '/owned-no-io',
      agentName: 'owned',
      status: 'idle' as const,
      messages: [],
      children: [],
      createdAt: 1,
      updatedAt: 1,
    },
  };
}
describe('finite cancellation metadata barrier', () => {
  it('settles completed before a Stop queued by onAccept, never completed after that Stop has executed', async () => {
    const controller = new AbortController();
    const promises = new WeakMap<object, number>();
    let actualPromiseId: number | undefined;
    const cancelledAtSettlement: boolean[] = [];
    const hook = createHook({
      init(id, type, _trigger, resource) {
        if (type === 'PROMISE') promises.set(resource, id);
      },
      promiseResolve(id) {
        if (id === actualPromiseId) cancelledAtSettlement.push(controller.signal.aborted);
      },
    });
    const onAccept = vi.fn(() => {
      queueMicrotask(() => controller.abort(new Error('owned queued Stop')));
      return undefined;
    });
    hook.enable();
    try {
      const running = runChain(
        {
          chain: [
            {
              id: 'route-agent',
              node: {
                contract: null,
                run: async () => ({
                  stateKey: 'route_decision',
                  artifact: { decision: 'accept_as_truth' },
                }),
              },
            },
          ],
          initialArtifacts: {},
          requirement: '',
          onAccept,
        },
        deps(controller.signal),
      );
      actualPromiseId = promises.get(running);
      expect(actualPromiseId).toBeTypeOf('number');
      expect((await running).status).toBe('completed');
      // Consumer resumption is later than actual Promise settlement. Stop may
      // already be visible here without having preceded the completed result.
      expect(controller.signal.aborted).toBe(true);
      expect(cancelledAtSettlement).toEqual([false]);
      expect(onAccept).toHaveBeenCalledTimes(1);
    } finally {
      hook.disable();
    }
  });
  it('never calls escalation acceptance after the queued Stop has executed', async () => {
    const controller = new AbortController();
    const acceptanceSignals: boolean[] = [];
    const committed: RunSnapshot[] = [];
    const outcome = runChain(
      {
        chain: [
          {
            id: 'route-agent',
            checkpointStage: 'final',
            node: {
              contract: null,
              run: async () => ({
                stateKey: 'route_decision',
                artifact: { decision: 'escalate_user' },
              }),
            },
          },
        ],
        loops: [{ from: 'route-agent', through: 'route-agent', cap: 1 }],
        initialArtifacts: {},
        requirement: '',
        onNodeDone: () =>
          queueMicrotask(() => controller.abort(new Error('owned queued escalation Stop'))),
        onAccept: () => {
          acceptanceSignals.push(controller.signal.aborted);
          return undefined;
        },
        onCheckpoint: async (_stage, snapshot) => {
          if (snapshot.status === 'aborted') committed.push(structuredClone(snapshot));
          return { action: 'continue' };
        },
      },
      deps(controller.signal),
    ).catch((error) => error as unknown);
    expect(await outcome).toBeInstanceOf(ChainAbortedError);
    expect(acceptanceSignals).toEqual([false]);
    expect(committed).toHaveLength(1);
  });
  it.each(['pause', 'reject'] as const)(
    'rechecks a queued Stop at the supplemented %s settlement boundary',
    async (settlement) => {
      const controller = new AbortController();
      const successor = vi.fn(async () => ({ stateKey: 'forbidden', artifact: true }));
      const committed: RunSnapshot[] = [];
      const outcome = runChain(
        {
          chain: [
            {
              id: 'route-agent',
              checkpointStage: 'final',
              node: {
                contract: null,
                run: async () => ({ stateKey: 'route_decision', artifact: {} }),
              },
            },
            { id: 'successor', node: { contract: null, run: successor } },
          ],
          resumedCompletedNodes: ['route-agent'],
          initialArtifacts: { route_decision: { decision: 'escalate_user' } },
          requirement: '',
          onCheckpoint: async (_stage, snapshot) => {
            if (snapshot.status === 'running') {
              queueMicrotask(() =>
                queueMicrotask(() => controller.abort(new Error('owned queued supplemented Stop'))),
              );
              if (settlement === 'reject') throw new Error('owned queued checkpoint rejection');
              return { action: 'pause' };
            }
            committed.push(structuredClone(snapshot));
            return { action: 'continue' };
          },
        },
        deps(controller.signal),
      ).catch((error) => error as unknown);
      expect(await outcome).toBeInstanceOf(ChainAbortedError);
      expect(committed).toHaveLength(1);
      expect(successor).not.toHaveBeenCalled();
    },
  );

  it.each(['continue', 'pause', 'reject'] as const)(
    'rechecks Stop after the final checkpoint settles with %s',
    async (settlement) => {
      const controller = new AbortController();
      let entered!: () => void;
      let release!: () => void;
      const checkpointEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const releaseCheckpoint = new Promise<void>((resolve) => {
        release = resolve;
      });
      const onAccept = vi.fn();
      const committed: RunSnapshot[] = [];
      const outcome = runChain(
        {
          chain: [
            {
              id: 'route-agent',
              checkpointStage: 'final',
              node: {
                contract: null,
                run: async () => ({
                  stateKey: 'route_decision',
                  artifact: { decision: 'accept_as_truth' },
                }),
              },
            },
          ],
          initialArtifacts: { immutable: 'original' },
          requirement: '',
          onAccept,
          onCheckpoint: async (_stage, snapshot) => {
            if (snapshot.status === 'running') {
              entered();
              await releaseCheckpoint;
              if (settlement === 'reject') throw new Error('owned final checkpoint rejection');
              return { action: settlement };
            }
            committed.push(structuredClone(snapshot));
            return { action: 'continue' };
          },
        },
        deps(controller.signal),
      ).catch((error) => error as unknown);
      await checkpointEntered;
      controller.abort(new Error('owned Stop while final checkpoint pending'));
      release();
      const result = await outcome;
      expect(result).toBeInstanceOf(ChainAbortedError);
      if (!(result instanceof ChainAbortedError))
        throw new Error('final checkpoint bypassed cancellation');
      expect(result.snapshot.status).toBe('aborted');
      expect(committed).toHaveLength(1);
      expect(committed[0]).toMatchObject({
        status: 'aborted',
        artifacts: { immutable: 'original' },
      });
      expect(onAccept).not.toHaveBeenCalled();
    },
  );
  it.each(['through', 'supplement', 'escalation'] as const)(
    'cannot publish a %s pause or successor after a pending checkpoint is cancelled',
    async (kind) => {
      const controller = new AbortController();
      let entered!: () => void;
      let release!: () => void;
      const checkpointEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const releaseCheckpoint = new Promise<void>((resolve) => {
        release = resolve;
      });
      const successor = vi.fn(async () => ({ stateKey: 'successor', artifact: 'forbidden' }));
      const onAccept = vi.fn();
      const committed: RunSnapshot[] = [];
      const route: ChainNodeDef = {
        id: 'route-agent',
        checkpointStage: 'final',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'route_decision',
            artifact: { decision: 'accept_as_truth' },
          }),
        },
      };
      const review: ChainNodeDef = {
        id: 'review',
        checkpointStage: 'brief',
        node: {
          contract: null,
          run: async () => ({ stateKey: 'plan_review', artifact: { verdict: 'escalate' } }),
        },
      };
      const opts: RunChainOptions = {
        chain: [
          kind === 'escalation' ? review : route,
          { id: 'successor', node: { contract: null, run: successor } },
        ],
        ...(kind === 'supplement'
          ? { resumedCompletedNodes: ['route-agent'] }
          : {
              loops: [
                {
                  from: kind === 'escalation' ? 'review' : 'route-agent',
                  through: kind === 'escalation' ? 'review' : 'route-agent',
                  cap: 1,
                },
              ],
            }),
        initialArtifacts:
          kind === 'supplement' ? { route_decision: { decision: 'escalate_user' } } : {},
        requirement: '',
        onAccept,
        onCheckpoint: async (_stage, snapshot) => {
          if (snapshot.status === 'running') {
            entered();
            await releaseCheckpoint;
            return { action: 'pause' };
          }
          committed.push(structuredClone(snapshot));
          return { action: 'continue' };
        },
      };
      const outcome = runChain(opts, deps(controller.signal)).catch((error) => error as unknown);
      await checkpointEntered;
      controller.abort(new Error('owned Stop at a pending pause'));
      release();
      expect(await outcome).toBeInstanceOf(ChainAbortedError);
      expect(committed).toHaveLength(1);
      expect(committed[0].status).toBe('aborted');
      expect(successor).not.toHaveBeenCalled();
      expect(onAccept).not.toHaveBeenCalled();
    },
  );

  it.each(['throw', 'artifact'] as const)(
    'recognizes parent cancellation returned as %s and retains the original artifacts',
    async (mode) => {
      const controller = new AbortController();
      const f = chain(async () => {
        controller.abort(new Error('typed-parent-cancel'));
        if (mode === 'throw') throw new Error('native-cancel-refusal');
        return { error: true };
      });
      const committed: RunSnapshot[] = [];
      const result = runChain(
        {
          chain: f.nodes,
          initialArtifacts: { immutable: 'original' },
          requirement: '',
          onCheckpoint: async (_stage, snapshot) => {
            committed.push(structuredClone(snapshot));
            return { action: 'continue' };
          },
        },
        deps(controller.signal),
      );
      await expect(result).rejects.toBeInstanceOf(ChainAbortedError);
      expect(committed.at(-1)).toMatchObject({
        status: 'aborted',
        completedNodes: ['plan'],
        artifacts: { immutable: 'original', 'original-plan': { goal: 'unchanged' } },
      });
      expect(committed.at(-1)!.artifacts).not.toHaveProperty('interrupted-output');
      expect(f.effects).not.toHaveBeenCalled();
    },
  );
  it('keeps cancellation authoritative and exposes a failed terminal commit without changing it into success', async () => {
    const controller = new AbortController();
    const f = chain(async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    let checkpoint: RunSnapshot | undefined;
    const result = runChain(
      {
        chain: f.nodes,
        initialArtifacts: {},
        requirement: '',
        onCheckpoint: async (_stage, snapshot) => {
          if (snapshot.status === 'aborted') {
            checkpoint = snapshot;
            throw new Error('synthetic disk commit failed');
          }
          return { action: 'continue' };
        },
      },
      deps(controller.signal),
    );
    await expect(result).rejects.toBeInstanceOf(ChainAbortedError);
    expect(checkpoint).toMatchObject({
      status: 'aborted',
      errors: ['chapter-abort-checkpoint-failed'],
    });
    expect(f.effects).not.toHaveBeenCalled();
  });
  it('bounds a stuck metadata writer without extending model authority and observes its late rejection', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const f = chain(async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    let rejectCommit!: (error: Error) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const result = runChain(
      {
        chain: f.nodes,
        initialArtifacts: {},
        requirement: '',
        onCheckpoint: async (_stage, snapshot) => {
          if (snapshot.status === 'aborted') {
            started();
            await new Promise<void>((_, reject) => {
              rejectCommit = reject;
            });
          }
          return { action: 'continue' };
        },
      },
      deps(controller.signal),
    );
    const failure = result.catch((error) => error as ChainAbortedError);
    await entered;
    await vi.advanceTimersByTimeAsync(5000);
    const outcome = await failure;
    expect(outcome).toBeInstanceOf(ChainAbortedError);
    if (!(outcome instanceof ChainAbortedError))
      throw new Error('cancelled chain unexpectedly succeeded');
    expect(outcome.snapshot).toMatchObject({
      status: 'aborted',
      errors: ['chapter-abort-checkpoint-timeout'],
    });
    rejectCommit(new Error('late commit failure'));
    await Promise.resolve();
    expect(f.effects).not.toHaveBeenCalled();
  });

  it('closes brief-reviewer-node with onNodeDone and completedNodes on Pass 2 early-exit so continue skips straight to writer', async () => {
    const events: string[] = [];
    let compilerRuns = 0;
    let reviewerRuns = 0;
    let writerRuns = 0;
    const nodes: ChainNodeDef[] = [
      {
        id: 'brief-compiler-node',
        node: {
          contract: {
            nodeId: 'brief-compiler-node',
            displayName: 'Brief Compiler',
            inputSchemaName: 's',
            outputSchemaName: 'o',
            requiredArtifactKeys: [],
            producedArtifactKeys: ['chapter_brief'],
            sideEffects: [],
          },
          run: async () => {
            compilerRuns += 1;
            return {
              stateKey: 'chapter_brief',
              artifact: {
                goal: '推进核心冲突',
                pov: 'char-1',
                plotPoints: ['场1'],
                promiseTasks: [],
                doNotWrite: compilerRuns === 1 ? ['旧禁写'] : ['旧禁写', '新禁写'],
              },
            };
          },
        },
      },
      {
        id: 'brief-reviewer-node',
        checkpointStage: 'brief',
        node: {
          contract: {
            nodeId: 'brief-reviewer-node',
            displayName: 'Brief Reviewer',
            inputSchemaName: 's',
            outputSchemaName: 'o',
            requiredArtifactKeys: ['chapter_brief'],
            producedArtifactKeys: ['plan_review'],
            sideEffects: ['call_model'],
          },
          run: async () => {
            reviewerRuns += 1;
            return {
              stateKey: 'plan_review',
              artifact: {
                verdict: 'revise',
                summary: '信息差冲突',
                findings: [
                  {
                    dimension: 'red-line',
                    severity: 'hard',
                    grounding: 'brief.goal',
                    note: '触发红线约束',
                  },
                ],
              },
            };
          },
        },
      },
      {
        id: 'draft-writer-agent',
        node: {
          contract: {
            nodeId: 'draft-writer-agent',
            displayName: 'Writer',
            inputSchemaName: 's',
            outputSchemaName: 'o',
            requiredArtifactKeys: ['chapter_brief'],
            producedArtifactKeys: ['draft.initial'],
            sideEffects: ['call_model'],
          },
          run: async () => {
            writerRuns += 1;
            return {
              stateKey: 'draft.initial',
              artifact: { title: '第七章', text: '正式正文落地。', wordCount: 7 },
            };
          },
        },
      },
    ];
    const loops = [{ from: 'brief-compiler-node', through: 'brief-reviewer-node', cap: 2 }];
    const paused = await runChain(
      {
        chain: nodes,
        initialArtifacts: {},
        requirement: 'ep-7',
        loops,
        onVerdictOverwritten: (nodeId) => events.push(`overwrite:${nodeId}`),
        onNodeDone: (nodeId, status) => events.push(`done:${nodeId}:${status}`),
      },
      deps(new AbortController().signal),
    );
    expect(paused.status).toBe('paused');
    expect(paused.escalatePause).toBe(true);
    expect(compilerRuns).toBe(2);
    expect(reviewerRuns).toBe(1);
    expect(writerRuns).toBe(0);
    expect(paused.completedNodes).toContain('brief-reviewer-node');
    expect(paused.pendingNodes).not.toContain('brief-reviewer-node');
    const overwriteIdx = events.indexOf('overwrite:brief-reviewer-node');
    expect(overwriteIdx).toBeGreaterThan(-1);
    expect(events[overwriteIdx + 1]).toBe('done:brief-reviewer-node:done');

    const resumed = await runChain(
      {
        chain: nodes,
        initialArtifacts: paused.artifacts,
        resumedCompletedNodes: paused.completedNodes,
        requirement: 'ep-7',
        loops,
      },
      deps(new AbortController().signal),
    );
    expect(resumed.status).toBe('completed');
    expect(compilerRuns).toBe(2);
    expect(reviewerRuns).toBe(1);
    expect(writerRuns).toBe(1);
  });
});
