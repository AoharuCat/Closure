import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { openDurableNativeWorkflow } from '../durableGatewayNativeWorkflowFixture';
import {
  __clearDurableRunBridgeForTest,
  getDurableRunBridge,
  RunStateStore,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { CLOSURE_PI_HOST_SCHEMA_VERSION } from '../../main/runtime/piDurable/hostSchema';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '../../main/runtime/piDurable/nativeOperation';
import { registerCliProviderAdapter } from '../../main/runtime/cliBridge/providerRegistry';
import { rmBestEffort } from './piDurableFixture';
import { runChain } from '../../../../agent/src/runtime/chainRunner';
import type { ChainNodeDef } from '../../../../agent/src/contracts/run';

const ref = { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' };
const projects: string[] = [];
const closers: Array<() => Promise<void>> = [];
const registrations: Array<() => void> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (registrations.length) registrations.pop()!();
  setTaskSlotResolver(undefined);
  __clearDurableRunBridgeForTest();
  for (const project of projects.splice(0)) {
    closeDb(project);
    rmBestEffort(project);
  }
});
function project() {
  const path = mkdtempSync(join(tmpdir(), 'native-chapter-checkpoint-'));
  projects.push(path);
  const doc = createEmptyProjectDocument('Owned cold chapter');
  doc.meta.id = 'owned-cold-chapter';
  doc.meta.theme = 'Owned cold chapter';
  saveProject(path, doc);
  return path;
}
function database(path: string) {
  return new Database(join(path, '.closure', 'runtime', 'pi-durable.sqlite'));
}
const response: GenerateFn = async (_messages, system) => ({
  finishReason: 'stop',
  content: JSON.stringify(
    system.includes('规划审核')
      ? { verdict: 'pass', summary: '卡可写', findings: [] }
      : system.includes('路由判决')
        ? { decision: 'accept_as_truth', reason: '正文符合任务' }
        : system.includes('Reader-Audit') || system.includes('审核')
          ? { verdict: 'pass', summary: '完整', dimensions: [], reasons: [] }
          : { title: '原任务卡', text: '主角终于抵达 B 城。', wordCount: 2800, chapterId: 'ep1' },
  ),
});

async function openRoot(path: string, now = Date.now, cli = false) {
  setTaskSlotResolver(() => ref);
  let dispatches = 0;
  if (cli)
    registrations.push(
      registerCliProviderAdapter({
        protocol: 'claude-code-cli',
        capabilities: {
          text: true,
          closureTools: false,
          streaming: true,
          structuredOutput: false,
          vision: false,
          toolIsolation: 'verified',
          dynamicTools: 'live',
          roundLimit: 'provider',
          usage: 'turn',
          exactResume: false,
          thinkingLevels: ['off'],
        },
        discover: async () => ({
          protocol: 'claude-code-cli',
          status: 'ready',
          checkedAt: now(),
          models: [],
        }),
        runTurn: async (_input, callbacks) => {
          dispatches++;
          callbacks.onVisibleRound?.('owned-response');
          const usage = { promptTokens: 4, completionTokens: 6, totalTokens: 10 };
          callbacks.onUsage?.(usage, 'owned-response');
          // A text-only provider terminates with text; onAssistant is a complete tool batch.
          return { text: 'Owned native answer', usage, usageComplete: false };
        },
        cancel: async () => undefined,
      }),
    );
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      dispatches++;
      return {
        model: ref.modelId,
        text: 'Owned native answer',
        finishReason: 'stop',
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'owned-cold-checkpoint-responder',
    contextWindow: 4096,
    maxOutputTokens: 2048,
  });
  const host = await openClosureDialogueHost({
    projectPath: path,
    gateway,
    now,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    ...(cli
      ? {
          qualifyExternalTurn: () => undefined,
          resolveExternalTurnMode: () => 'text-only' as const,
          resolveExternalModel: () => ({
            ...ref,
            protocol: 'claude-code-cli' as const,
            cliExecutable: 'owned-controlled-no-process',
            baseUrl: '',
            apiKey: '',
            capability: 'text' as const,
          }),
        }
      : {}),
  });
  closers.push(() => host.close());
  const root = await host.ports.runNativeOperationRoot!({
    projectPath: path,
    source: 'chapter-chain',
    invocationKey: 'chapter:parent',
    attempt: 1,
    rootCallKey: 'first#1',
    role: 'review-judge',
    userContent: 'Owned original request',
    capture: captureNativeOperation(
      {
        projectPath: path,
        roles: {
          'review-judge': { slot: 'review-judge' },
          'chain-mutation': {
            slot: 'review-judge',
            permissionMode: 'suggest',
            toolCandidates: [
              {
                id: 'chapter_read',
                description: 'Read an owned chapter',
                parametersJson: {
                  type: 'object',
                  properties: { chapterId: { type: 'string' } },
                  required: ['chapterId'],
                },
              },
            ],
          },
        },
        runPlan: { planId: 'owned-checkpoint-plan' },
      },
      () => ({ ceilingTokens: 1000000 }),
    ),
  });
  const operation = root.operation;
  const snapshot = {
    runId: 'exact-run',
    projectPath: path,
    status: 'paused',
    currentNodeId: 'brief-reviewer-agent',
    completedNodes: ['brief-reviewer-agent'],
    pendingNodes: ['draft-writer-agent'],
    artifacts: {
      native_chapter_operation: {
        source: 'chapter-chain',
        invocationKey: 'chapter:parent',
        attempt: 1,
        local: true,
        operation,
      },
      native_chain_execution: {
        version: 1,
        projectPath: path,
        parentSessionId: 'parent',
        executionKey: 'chapter:parent',
        nodes: { 'brief-reviewer-agent': { attempt: 2, completed: true } },
        loops: {},
      },
      chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Retain the original task' } },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
  return { host, operation, snapshot, dispatches: () => dispatches };
}

describe('native-only complete chapter checkpoint', () => {
  it('persists the actual production workflow pause and cold loads it without the retired bridge', async () => {
    __clearDurableRunBridgeForTest();
    expect(getDurableRunBridge()).toBeNull();
    const path = project();
    const phaseA = await openDurableNativeWorkflow(path, response);
    closers.push(phaseA.close);
    const parent = phaseA.runtime.createSession({
      agentName: 'creative-director',
      projectPath: path,
    });
    const artifacts = {
      scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
      chapter_brief_input: {
        episodeId: 'ep1',
        brief: { goal: 'RETAIN_EXACT_COLD_BRIEF', tone: '紧张' },
      },
      settings_context: 'Frozen settings',
      promise_registry: { promises: [], beats: [], version: 0 },
    };
    await phaseA.prepare(parent.id, artifacts);
    const paused = await phaseA.runtime.runChapterChain(parent.id, artifacts, {
      mode: { pauseStages: ['brief'], escalateMode: 'ask' },
    });
    expect(paused.status, JSON.stringify(paused)).toBe('paused');
    const saved = phaseA.runtime.getChainSnapshot(parent.id)!;
    expect(saved.artifacts.chapter_brief).toBeTruthy();
    await phaseA.close();
    closers.pop();
    evictSession(parent.id);
    const resumedCalls: string[] = [];
    const phaseB = await openDurableNativeWorkflow(
      path,
      async (...args) => {
        resumedCalls.push(args[1]);
        return response(...args);
      },
      new RunStateStore(),
    );
    closers.push(phaseB.close);
    expect(phaseB.runtime.getChainSnapshot(parent.id)).toBeUndefined();
    await expect(phaseB.runtime.loadChainSnapshotForResume(parent.id, path)).rejects.toThrow(
      'expected-run-required',
    );
    const restored = await phaseB.runtime.loadChainSnapshotForResume(parent.id, path, paused.runId);
    expect(restored).toEqual(saved);
    await expect(
      phaseB.runtime.loadChainSnapshotForResume(parent.id, path, 'foreign-run'),
    ).rejects.toThrow('run-mismatch');
    await phaseB.runtime.claimChapterSnapshotForResume(parent.id, path, paused.runId);
    const redone = await phaseB.runtime.runChapterChain(
      parent.id,
      {},
      {
        resume: { fromSnapshot: true },
        redo: { nodeId: 'draft-writer-agent', feedback: '保留原任务卡' },
        mode: { pauseStages: ['draft'], escalateMode: 'ask' },
      },
    );
    expect(redone.status, JSON.stringify(redone)).toBe('paused');
    expect(redone.runId).not.toBe(paused.runId);
    const next = await phaseB.runtime.loadChainSnapshotForResume(parent.id, path, redone.runId);
    for (const id of saved.completedNodes) expect(next?.completedNodes).toContain(id);
    expect(resumedCalls.some((system) => system.includes('规划审核'))).toBe(false);
    expect(next?.artifacts.chapter_brief_input).toEqual(saved.artifacts.chapter_brief_input);
    expect(getDurableRunBridge()).toBeNull();
    const db = database(path);
    try {
      expect(
        db.prepare('SELECT count(*) AS n FROM closure_pi_chapter_checkpoints').get(),
      ).toMatchObject({ n: expect.any(Number) });
    } finally {
      db.close();
    }
  });

  it.each(['run', 'revision', 'hash', 'project', 'parent'] as const)(
    'refuses a wrong %s locator with no new attempt or effects',
    async (kind) => {
      const path = project();
      const fixture = await openRoot(path);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: fixture.snapshot,
      });
      const changed = {
        ...exact,
        ...(kind === 'run'
          ? { runId: 'other' }
          : kind === 'revision'
            ? { revision: exact.revision + 1 }
            : kind === 'hash'
              ? { snapshotHash: '0'.repeat(64) }
              : kind === 'project'
                ? { projectPath: `${path}-foreign` }
                : { parentSessionId: 'other' }),
      };
      await expect(
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: changed }),
      ).rejects.toThrow();
      expect(fixture.dispatches()).toBe(1);
      const current = await fixture.host.ports.readNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        expectedRunId: 'exact-run',
      });
      expect(current?.ref).toEqual(exact);
    },
  );

  it('atomically consumes once, preserves immutable versions and rejects foreign/serialized claims', async () => {
    const path = project();
    const fixture = await openRoot(path);
    const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: fixture.snapshot,
    });
    const outcomes = await Promise.allSettled([
      fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
      fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
    ]);
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const successor = { ...fixture.snapshot, runId: 'successor' };
    await expect(
      fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: successor,
        claim: { kind: 'native-chapter-checkpoint-claim', abort: new AbortController().signal },
      }),
    ).rejects.toThrow('claim-untrusted');
    const successful = outcomes.find((result) => result.status === 'fulfilled');
    if (successful?.status !== 'fulfilled') throw new Error('no valid claim');
    const next = await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: successor,
      claim: successful.value,
    });
    expect(next.revision).toBe(exact.revision + 1);
    await expect(
      fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
    ).rejects.toThrow('native-chapter-checkpoint-run-mismatch');
    expect(fixture.dispatches()).toBe(1);
  });

  it('refuses canceled execution while retaining the exact snapshot for cancellation inspection', async () => {
    const path = project();
    const fixture = await openRoot(path);
    const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: fixture.snapshot,
    });
    await fixture.host.ports.cancelNativeOperation!({
      operation: fixture.operation,
      reason: 'explicit author Stop',
    });
    await expect(
      fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
    ).rejects.toThrow();
    expect(fixture.dispatches()).toBe(1);
    const projection = await fixture.host.ports.readNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      expectedRunId: 'exact-run',
      forCancellation: true,
    });
    expect(projection?.snapshot).toEqual(fixture.snapshot);
  });

  it.each(['completed', 'error', 'aborted'] as const)(
    'does not resurrect %s control state',
    async (status) => {
      const path = project();
      const fixture = await openRoot(path);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: { ...fixture.snapshot, status },
      });
      await expect(
        fixture.host.ports.readNativeChapterCheckpoint!({
          projectPath: path,
          parentSessionId: 'parent',
          expectedRunId: exact.runId,
        }),
      ).rejects.toThrow('terminal');
      await expect(
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
      ).rejects.toThrow('native-chapter-checkpoint-terminal');
      expect(fixture.dispatches()).toBe(1);
    },
  );

  it('detects changed full snapshot and original binding rather than accepting display facts', async () => {
    const path = project();
    const fixture = await openRoot(path);
    const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: fixture.snapshot,
    });
    const db = database(path);
    try {
      db.prepare(
        "UPDATE closure_pi_chapter_checkpoints SET snapshot_json=json_set(snapshot_json,'$.artifacts.chapter_brief_input.brief.goal','foreign goal')",
      ).run();
      await expect(
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
      ).rejects.toThrow('snapshot-hash-mismatch');
      db.prepare('UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?').run(
        JSON.stringify(fixture.snapshot),
      );
      db.prepare(
        "UPDATE closure_pi_bindings SET binding_json=json_set(binding_json,'$.fixtureSourceDrift',1)",
      ).run();
      await expect(
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
      ).rejects.toThrow('original-changed');
    } finally {
      db.close();
    }
    expect(fixture.dispatches()).toBe(1);
  });

  it('keeps original CLI deadline/unknown hold and never refreshes it at cold consumption', async () => {
    const path = project();
    let clock = Date.now();
    const fixture = await openRoot(path, () => clock, true);
    const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: fixture.snapshot,
    });
    const db = database(path);
    try {
      const original = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
      expect(original).toHaveLength(1);
      expect(original[0]).toMatchObject({ status: 'unknown' });
      const row = db.prepare('SELECT deadline_ms FROM closure_pi_chapter_checkpoints').get() as {
        deadline_ms: number;
      };
      clock = row.deadline_ms;
      // Observational deadline: cold consumption retains original deadline_ms provenance and unknown hold without wall-clock expiry refusal.
      const claim = await fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact });
      expect(claim.abort.aborted).toBe(false);
      expect(db.prepare('SELECT deadline_ms FROM closure_pi_chapter_checkpoints').get()).toEqual(
        row,
      );
      expect(db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
        original,
      );
      expect(fixture.dispatches()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('retains original absolute deadline provenance on consumed continuation without wall-clock abort', async () => {
    const path = project();
    let clock = Date.now();
    const fixture = await openRoot(path, () => clock, true);
    const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: fixture.snapshot,
    });
    const db = database(path);
    try {
      const row = db.prepare('SELECT deadline_ms FROM closure_pi_chapter_checkpoints').get() as {
        deadline_ms: number;
      };
      const before = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
      clock = row.deadline_ms - 20;
      const claim = await fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact });
      expect(claim.abort.aborted).toBe(false);
      expect(db.prepare('SELECT deadline_ms FROM closure_pi_chapter_checkpoints').get()).toEqual(
        row,
      );
      expect(db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
        before,
      );
      expect(fixture.dispatches()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('refuses unknown native effects without clearing their original receipt or model accounting', async () => {
    const path = project();
    const fixture = await openRoot(path);
    const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: fixture.snapshot,
    });
    await expect(
      fixture.host.ports.runNativeOperationTool!(
        {
          operation: fixture.operation,
          role: 'chain-mutation',
          invocationKey: 'owned-uncertain-read',
          toolId: 'chapter_read',
          params: { chapterId: 'old' },
        },
        async (ctx) => {
          (ctx as typeof ctx & { markEffectStarted: () => void }).markEffectStarted();
          throw new Error('owned effect outcome uncertain');
        },
      ),
    ).rejects.toThrow('owned effect outcome uncertain');
    const db = database(path);
    try {
      const before = db.prepare('SELECT status,result_json FROM closure_pi_occurrences').all();
      expect(before).toContainEqual(expect.objectContaining({ status: 'unknown' }));
      await expect(
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
      ).rejects.toThrow('effect-unknown');
      expect(db.prepare('SELECT status,result_json FROM closure_pi_occurrences').all()).toEqual(
        before,
      );
      expect(fixture.dispatches()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('retains exact loop cap/count/revision through native SQLite and author redo; plain runners keep their existing independent count', async () => {
    const path = project();
    const fixture = await openRoot(path);
    let writerCalls = 0,
      routeCalls = 0;
    const chain: ChainNodeDef[] = [
      {
        id: 'writer',
        node: {
          contract: null,
          run: async () => ({
            stateKey: 'draft.initial',
            artifact: { text: `real revision ${++writerCalls}` },
          }),
        },
      },
      {
        id: 'route-agent',
        checkpointStage: 'final',
        node: {
          contract: null,
          run: async () => {
            routeCalls++;
            return {
              stateKey: 'route_decision',
              artifact: { decision: 'auto_revise', reason: 'test the real finite loop' },
            };
          },
        },
      },
    ];
    const nativeChainScope = { parentSessionId: 'parent', executionKey: 'chapter:parent' };
    const loops = [{ from: 'writer', through: 'route-agent', cap: 1 }];
    const initialArtifacts: Record<string, unknown> = structuredClone(fixture.snapshot.artifacts);
    delete initialArtifacts.native_chain_execution;
    const deps = {
      sessionContext: {
        id: 'chain-child',
        projectPath: path,
        agentName: 'chapter-chain',
        status: 'idle' as const,
        messages: [],
        children: [],
        createdAt: 1,
        updatedAt: 1,
      },
      signal: new AbortController().signal,
      generate: async () => {
        throw new Error('pure runner test cannot generate');
      },
    };
    const first = await runChain(
      { chain, loops, initialArtifacts, nativeChainScope, requirement: '' },
      deps,
    );
    expect(first.status).toBe('paused');
    expect(first.revisionCount).toBe(1);
    expect(writerCalls).toBe(2);
    expect(routeCalls).toBe(2);
    const saved = await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: first,
    });
    const loaded = await fixture.host.ports.readNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      expectedRunId: first.runId,
    });
    const snapshot = loaded!.snapshot as typeof first;
    const claim = await fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: saved });
    writerCalls = 0;
    routeCalls = 0;
    const redone = await runChain(
      { chain, loops, initialArtifacts: snapshot.artifacts, nativeChainScope, requirement: '' },
      deps,
    );
    expect(redone.status).toBe('paused');
    expect(redone.revisionCount).toBe(1);
    expect(writerCalls).toBe(1);
    expect(routeCalls).toBe(1);
    await fixture.host.ports.persistNativeChapterCheckpoint!({
      projectPath: path,
      parentSessionId: 'parent',
      operation: fixture.operation,
      snapshot: redone,
      claim,
    });
    writerCalls = 0;
    routeCalls = 0;
    await runChain({ chain, loops, initialArtifacts: snapshot.artifacts, requirement: '' }, deps);
    expect(writerCalls).toBe(2);
    expect(routeCalls).toBe(2);
    for (const kind of ['missing', 'changed-cap'] as const) {
      writerCalls = 0;
      routeCalls = 0;
      const artifacts = structuredClone(snapshot.artifacts);
      if (kind === 'missing')
        delete (artifacts.native_chain_execution as { loops?: unknown }).loops;
      await expect(
        runChain(
          {
            chain,
            loops: kind === 'changed-cap' ? [{ ...loops[0], cap: 2 }] : loops,
            initialArtifacts: artifacts,
            nativeChainScope,
            requirement: '',
          },
          deps,
        ),
      ).rejects.toThrow('loop-checkpoint-conflict');
      expect(writerCalls).toBe(0);
      expect(routeCalls).toBe(0);
    }
    expect(fixture.dispatches()).toBe(1);
  });

  it.each(['actor', 'project', 'permissions'] as const)(
    'rechecks original current %s authority at consumption',
    async (field) => {
      const path = project();
      const fixture = await openRoot(path);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: fixture.snapshot,
      });
      const db = database(path);
      try {
        const attempts = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
        if (field === 'actor')
          db.prepare(
            "UPDATE closure_pi_authority SET actor='foreign-actor' WHERE scope='conversation'",
          ).run();
        else if (field === 'project')
          db.prepare(
            "UPDATE closure_pi_authority SET project_path=? WHERE scope='conversation'",
          ).run(`${path}-foreign`);
        else
          db.prepare(
            "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation'",
          ).run();
        await expect(
          fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
        ).rejects.toThrow();
        expect(db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
          attempts,
        );
        expect(fixture.dispatches()).toBe(1);
      } finally {
        db.close();
      }
    },
  );

  it('cancels the exact cold paused operation without consuming it or altering its old attempts', async () => {
    const path = project();
    const fixture = await openDurableNativeWorkflow(path, response);
    closers.push(fixture.close);
    const parent = fixture.runtime.createSession({
      agentName: 'creative-director',
      projectPath: path,
    });
    const artifacts = {
      scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
      chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Cancel exact native pause' } },
      settings_context: 'Frozen',
      promise_registry: { promises: [], beats: [], version: 0 },
    };
    await fixture.prepare(parent.id, artifacts);
    const paused = await fixture.runtime.runChapterChain(parent.id, artifacts, {
      mode: { pauseStages: ['brief'], escalateMode: 'ask' },
    });
    expect(paused.status).toBe('paused');
    const db = database(path);
    try {
      const attempts = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
      await fixture.runtime.cancelChapterOperation(parent.id, path, paused.runId);
      const saved = db
        .prepare(
          'SELECT version.snapshot_json FROM closure_pi_chapter_current AS current JOIN closure_pi_chapter_checkpoints AS version USING (project_path,parent_session_id,run_id,revision) WHERE current.parent_session_id=? AND current.run_id=?',
        )
        .get(parent.id, paused.runId) as { snapshot_json: string };
      expect(JSON.parse(saved.snapshot_json)).toMatchObject({ status: 'aborted' });
      expect(db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
        attempts,
      );
      await expect(
        fixture.runtime.claimChapterSnapshotForResume(parent.id, path, paused.runId),
      ).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it('upgrades a genuine v13 shape additively without manufacturing a checkpoint for an older displayed pause', async () => {
    const path = project();
    const first = await openRoot(path);
    await first.host.close();
    closers.pop();
    const db = database(path);
    let attempts: unknown;
    try {
      attempts = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
      db.exec(
        'DROP TABLE closure_pi_chapter_current; DROP TABLE closure_pi_chapter_checkpoints; DROP TABLE closure_pi_workbench_checkpoints; DROP TABLE closure_pi_workbench_history; DROP TABLE closure_pi_workbench_drafts; DROP TABLE closure_pi_native_owner_binding; ALTER TABLE closure_pi_authority DROP COLUMN workbench_json; ALTER TABLE closure_pi_authority DROP COLUMN owner_scope_json; UPDATE closure_pi_host_schema SET version=13',
      );
    } finally {
      db.close();
    }
    const next = await openRoot(path);
    expect(next.dispatches()).toBe(0); // exact completed original replay, no new model request
    await expect(
      next.host.ports.readNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        expectedRunId: 'old-display-only-run',
      }),
    ).resolves.toBeUndefined();
    const migrated = database(path);
    try {
      expect(migrated.prepare('SELECT version FROM closure_pi_host_schema').get()).toEqual({
        version: CLOSURE_PI_HOST_SCHEMA_VERSION,
      });
      expect(migrated.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
        attempts,
      );
      expect(
        migrated.prepare('SELECT count(*) AS n FROM closure_pi_chapter_checkpoints').get(),
      ).toEqual({ n: 0 });
    } finally {
      migrated.close();
    }
  });
});
