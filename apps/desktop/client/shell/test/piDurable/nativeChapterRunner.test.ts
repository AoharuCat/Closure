import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type {
  NativeDialoguePorts,
  PiNativeChildInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { RunChainOptions, RunSnapshot } from '../../../../agent/src/contracts/run';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { runChain, NATIVE_CHAIN_EXECUTION_KEY } from '../../../../agent/src/runtime/chainRunner';
import { currentChainNodeScope } from '../../../../agent/src/runtime/chainNodeScope';
import {
  getDurableRunBridge,
  setDurableRunBridge,
} from '../../../../agent/src/runtime/durableRunBridge';
import {
  createNativeChapterOperation,
  NATIVE_CHAPTER_SOURCE_BASIS,
} from '../../../../agent/src/nodes/native-chapter-operation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { rmBestEffort } from './piDurableFixture';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: Record<string, unknown>) => ({ ...ref, protocol: 'openai-compatible' }),
    handleGenerateText: async () => {
      throw new Error('actual provider forbidden');
    },
    handleGenerateTextStream: async () => {
      throw new Error('actual provider forbidden');
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));

const hosts: ClosureDialogueHost[] = [];
const projects: string[] = [];
const plan = { keyId: 'plan', modelId: 'plan-fixture' };
const writer = { keyId: 'writer', modelId: 'writer-fixture' };
afterEach(async () => {
  setTaskSlotResolver(undefined);
  setDurableRunBridge(null);
  while (hosts.length) await hosts.pop()!.close();
  for (const project of projects.splice(0)) rmBestEffort(project);
});

async function fixture(failAfterPlan = false) {
  const projectPath = mkdtempSync(join(tmpdir(), 'native-real-chain-'));
  projects.push(projectPath);
  writeFileSync(
    join(projectPath, 'project.yaml'),
    JSON.stringify({ meta: { theme: 'fixture' }, novel: { chapters: [] } }),
  );
  setDurableRunBridge(null);
  setTaskSlotResolver((slot) =>
    slot === 'writer-draft' ? { ...writer, thinking: 'off' } : { ...plan, thinking: 'off' },
  );
  const capture = captureNativeOperation(
    {
      projectPath,
      roles: {
        'plan-review': { slot: 'plan-review', maxOutputTokens: 64 },
        'writer-draft': {
          slot: 'writer-draft',
          maxOutputTokens: 128,
          toolCandidates: [],
          permissionMode: 'suggest',
          maxRounds: 2,
        },
      },
      runPlan: { planId: 'actual-native-chain-fixture' },
    },
    () => ({ ceilingTokens: 4096 }),
  );
  const calls: GatewayDispatchCall[] = [];
  const children: PiNativeChildInput[] = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      await currentNativePreparationContext()?.assertCurrent();
      calls.push(call);
      return {
        model: call.payload.ref.modelId,
        text: `answer-${call.payload.ref.keyId}`,
        finishReason: 'stop',
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  for (const model of [plan, writer])
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'bounded-offline-native-runner',
      contextWindow: 256,
      maxOutputTokens: 256,
    });
  const open = async () => {
    const host = await openClosureDialogueHost({
      projectPath,
      actor: 'actual-chain-fixture',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 4096 }) },
    });
    hosts.push(host);
    return host;
  };
  const host = await open();
  const fixtureReadContext: import('@closure/shared-contracts').NativeReadContext = {
    version: 1,
    projectPath,
    sessionId: 'chapter-parent',
    workId: 'fixture-work',
    originalRequestId: 'fixture-req',
    h: { kind: 'whole-book-author-plan' },
    t: { kind: 'unknown', reason: 'fixture' },
    pov: { kind: 'author' },
    target: { episodeId: 'episode-1' },
    presentationOrder: { orderedEpisodeIds: ['episode-1'], witnessSha256: '0'.repeat(64) },
    provenance: { source: 'native-question', questionEntryId: '1', answerEntryId: '2' },
    contextSha256: '1'.repeat(64),
    binding: {
      originalBindingHash: '2'.repeat(64),
      inputEntryId: '1',
      inputSha256: '3'.repeat(64),
      sourceWitnessSha256: '4'.repeat(64),
      question: {
        projectPath,
        sessionId: 'chapter-parent',
        conversationId: '1',
        entryId: '1',
        questionId: 'q',
        sha256: '5'.repeat(64),
      },
      answerEntryId: '2',
    },
  };
  const initial: Record<string, unknown> = {
    chapter_brief_input: { episodeId: 'episode-1' },
    episode_outlines: [{ id: 'episode-1' }],
    scene_graph: { nodes: [] },
    [NATIVE_CHAPTER_SOURCE_BASIS]: {
      version: 1,
      project: readNativeChapterProjectDocument(projectPath),
      style: { state: 'absent' },
      world: { state: 'absent' },
      priorChapters: [],
    },
  };
  async function run(
    activeHost: ClosureDialogueHost,
    artifacts: Record<string, unknown>,
    extra: Partial<RunChainOptions> = {},
    resuming = false,
  ) {
    if (resuming && !artifacts.read_context)
      artifacts.read_context = { context: fixtureReadContext };
    const ports: NativeDialoguePorts = {
      ...activeHost.ports,
      readNativeReadContext: async () => ({
        status: 'qualified' as const,
        context: fixtureReadContext,
      }),
      createNativeChapterSourceValidator: async (source) =>
        createNativeChapterSourceValidator({
          ...source,
          readOriginalSourceRevisions: async (input) =>
            activeHost.ports.readNativeOperationSourceRevisions!(input),
          readReceipts: async (input) => activeHost.ports.readNativeOperationSourceReceipts!(input),
        }),
    };
    const operation = createNativeChapterOperation({
      ports,
      projectPath,
      parentSessionId: 'chapter-parent',
      artifacts,
      control: resuming ? undefined : { capture },
      resuming,
    });
    const signal = new AbortController().signal;
    const snapshot = await runChain(
      {
        initialArtifacts: artifacts,
        requirement: 'write the fixture chapter',
        nativeChainScope: {
          parentSessionId: 'chapter-parent',
          executionKey: operation.executionKey,
        },
        durableChainScope: { parentSessionId: 'chapter-parent' },
        chain: [
          {
            id: 'plan-review',
            checkpointStage: 'brief',
            node: {
              contract: null,
              run: async () => {
                expect(getDurableRunBridge()).toBeNull();
                expect(currentChainNodeScope()?.identity).toBeNull();
                const result = await operation.generate(
                  [
                    {
                      id: 'projection',
                      role: 'user',
                      content: 'review the chapter plan',
                      createdAt: 1,
                    },
                  ],
                  'plan',
                  [],
                  signal,
                  { taskType: 'plan-review', invocation: { key: 'plan', attempt: 1 } },
                );
                if (failAfterPlan) {
                  failAfterPlan = false;
                  throw new Error('controlled interruption after committed model answer');
                }
                return { stateKey: 'plan', artifact: result.content };
              },
            },
          },
          {
            id: 'draft-writer-agent',
            node: {
              contract: null,
              run: async () => {
                expect(currentChainNodeScope()?.nativeExecution).toMatchObject({
                  nodeId: 'draft-writer-agent',
                  attempt: expect.any(Number),
                });
                const control = await operation.child('writer-draft');
                const input: PiNativeChildInput = {
                  childSessionId: `writer-child:${control.invocationKey}`,
                  parentSessionId: 'chapter-parent',
                  projectPath,
                  role: 'draft-writer-agent',
                  requestId: `writer-turn:${control.invocationKey}`,
                  systemPrompt: 'write the chapter',
                  taskPrompt: 'draft',
                  tools: [],
                  permissionMode: 'suggest',
                  abort: signal,
                  maxRounds: 2,
                  operation: control,
                };
                children.push(input);
                const result = await activeHost.ports.runNativeChild(input, async () => {
                  throw new Error('no effects granted');
                });
                if (result.status !== 'completed')
                  throw new Error(result.status === 'error' ? result.error : result.status);
                return { stateKey: 'draft.initial', artifact: result };
              },
            },
          },
        ],
        ...extra,
      },
      {
        generate: operation.generate,
        sessionContext: {
          id: 'director-child',
          agentName: 'director',
          projectPath,
          status: 'idle',
          messages: [],
          children: [],
          createdAt: 1,
          updatedAt: 1,
        },
        signal,
      },
    );
    return snapshot;
  }
  function facts() {
    const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      return db
        .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid')
        .all()
        .map((row) => JSON.parse((row as { binding_json: string }).binding_json));
    } finally {
      db.close();
    }
  }
  return { projectPath, host, initial, calls, children, run, open, facts };
}

describe('actual chain runner native node admission without the legacy bridge', () => {
  it('runs plan and full writer child under the same real native original and shared budget', async () => {
    const f = await fixture();
    const snapshot = await f.run(f.host, f.initial);
    expect(snapshot.status, JSON.stringify(snapshot.errors)).toBe('completed');
    expect(f.calls.map((call) => call.payload.ref)).toEqual([plan, writer]);
    expect(f.children[0].operation?.invocationKey).toContain(
      ':node:draft-writer-agent:revision:1:writer-draft:child:1',
    );
    const budgets = f.facts().map((binding) => binding.runBudget);
    expect(budgets).toHaveLength(2);
    expect(budgets[1]).toEqual(budgets[0]);
    expect(budgets[0].ceilingTokens).toBe(4096);
  });

  it('cold checkpoint skips completed work and preserves the exact original, frozen writer and locator', async () => {
    const f = await fixture();
    const paused = await f.run(f.host, f.initial, {
      onCheckpoint: async () => ({ action: 'pause' }),
    });
    expect(paused.status).toBe('paused');
    expect(f.calls).toHaveLength(1);
    const checkpoint = JSON.parse(JSON.stringify(paused.artifacts)) as Record<string, unknown>;
    await f.host.close();
    setTaskSlotResolver(() => ({ keyId: 'changed-settings', modelId: 'changed' }));
    const cold = await f.run(
      await f.open(),
      checkpoint,
      { resumedCompletedNodes: paused.completedNodes },
      true,
    );
    expect(cold.status, JSON.stringify(cold.errors)).toBe('completed');
    expect(f.calls.map((call) => call.payload.ref)).toEqual([plan, writer]);
    expect(cold.artifacts[NATIVE_CHAIN_EXECUTION_KEY]).toMatchObject({
      executionKey: 'chapter:chapter-parent',
      nodes: {
        'plan-review': { attempt: 1, completed: true },
        'draft-writer-agent': { attempt: 1, completed: true },
      },
    });
    expect(f.facts()[1].runBudget).toEqual(f.facts()[0].runBudget);
  });

  it('refuses altered checkpoint scope before any new model or child dispatch', async () => {
    const f = await fixture();
    const paused = await f.run(f.host, f.initial, {
      onCheckpoint: async () => ({ action: 'pause' }),
    });
    const checkpoint = structuredClone(paused.artifacts);
    (checkpoint[NATIVE_CHAIN_EXECUTION_KEY] as { executionKey: string }).executionKey =
      'another-operation';
    await expect(
      f.run(f.host, checkpoint, { resumedCompletedNodes: paused.completedNodes }, true),
    ).rejects.toThrow('checkpoint-conflict');
    expect(f.calls).toHaveLength(1);
    expect(f.children).toHaveLength(0);
  });

  it('retains source validation before the newly reachable paid writer request', async () => {
    const f = await fixture();
    const paused = await f.run(f.host, f.initial, {
      onCheckpoint: async () => ({ action: 'pause' }),
    });
    writeFileSync(
      join(f.projectPath, 'project.yaml'),
      JSON.stringify({ meta: { theme: 'changed source' }, novel: { chapters: [] } }),
    );
    const result: RunSnapshot = await f.run(
      f.host,
      structuredClone(paused.artifacts),
      { resumedCompletedNodes: paused.completedNodes },
      true,
    );
    expect(result.status).toBe('error');
    expect(result.errors?.join(' ')).toMatch(/source|basis/);
    expect(f.calls).toHaveLength(1);
  });
});

describe('actual native runner reentry and interrupted delivery', () => {
  it('adjudicates deliberate completed-node reentry as new physical work on the same original budget', async () => {
    const f = await fixture();
    const first = await f.run(f.host, f.initial);
    expect(first.status).toBe('completed');
    const original = f.facts()[0].runBudget;
    const next = await f.run(f.host, structuredClone(first.artifacts), {}, true);
    expect(next.status, JSON.stringify(next.errors)).toBe('completed');
    expect(f.calls).toHaveLength(4);
    expect(f.children[1].operation?.invocationKey).toContain(':revision:2:');
    expect(new Set(f.facts().map((binding) => binding.runBudget.budgetRef))).toEqual(
      new Set([original.budgetRef]),
    );
    const state = next.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
      nodes: Record<string, { attempt: number; completed: boolean }>;
    };
    expect(state.nodes['plan-review']).toEqual({ attempt: 2, completed: true });
    expect(state.nodes['draft-writer-agent']).toEqual({ attempt: 2, completed: true });
  });
  it('redelivers an incomplete native node through its exact committed answer without charging it twice', async () => {
    const f = await fixture(true);
    const interrupted = await f.run(f.host, f.initial);
    expect(interrupted.status).toBe('error');
    expect(f.calls).toHaveLength(1);
    const before = f.facts()[0];
    const state = interrupted.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
      nodes: Record<string, { attempt: number; completed: boolean }>;
    };
    expect(state.nodes['plan-review']).toEqual({ attempt: 1, completed: false });
    await f.host.close();
    const cold = await f.open();
    const next = await f.run(
      cold,
      structuredClone(interrupted.artifacts),
      { resumedCompletedNodes: interrupted.completedNodes },
      true,
    );
    expect(next.status, JSON.stringify(next.errors)).toBe('completed');
    expect(f.calls.map((call) => call.payload.ref)).toEqual([plan, writer]);
    expect(f.facts()[0]).toEqual(before);
    expect(f.facts()[1].runBudget).toEqual(before.runBudget);
    expect(
      (next.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as typeof state).nodes['plan-review'],
    ).toEqual({ attempt: 1, completed: true });
  });
});
