import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import {
  RunStateStore,
  setTaskSlotResolver,
  __clearDurableRunBridgeForTest,
} from '@closure/desktop-agent';
import { openDurableNativeWorkflow } from '../durableGatewayNativeWorkflowFixture';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { rmBestEffort } from './piDurableFixture';

const seam = vi.hoisted(() => ({
  runtime: undefined as WorkflowRuntime | undefined,
  handle: vi.fn(),
  held: false,
  userData: '',
}));
vi.mock('electron', () => ({
  ipcMain: { handle: seam.handle },
  app: { getPath: () => seam.userData || process.env.APPDATA!, isPackaged: false },
}));
vi.mock('../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => {
    if (!seam.runtime) throw new Error('owned-runtime-unavailable');
    return seam.runtime;
  },
  acquireProjectRun: () => {
    if (seam.held) throw new Error('unexpected concurrent project lease');
    seam.held = true;
    return {
      ok: true,
      release: () => {
        seam.held = false;
      },
    };
  },
  CHAIN_RUN_LEASE_ID: 'owned-native-checkpoint-ipc',
  clearSessionUserStopped: () => {},
  registerStreamAbortController: () => {},
  unregisterStreamAbortController: () => {},
  setChainRunStubSession: () => {},
}));
// The project reader exposes the real owned file to this handler. Model admission,
// source/actor/permissions/operation/checkpoint and all generation calls are real native.
vi.mock('../../main/sync', async (original) => ({
  ...(await original<typeof import('../../main/sync')>()),
  loadProject: (path: string) => JSON.parse(readFileSync(join(path, 'project.yaml'), 'utf8')),
}));
import { registerClosureChainIpc } from '../../main/ipc/closureChainIpc';
import {
  createChapterSummaryQualifier,
  resolveResumeEffectivePermissionMode,
} from '../../main/ipc/chapterResumeAuthorityHelper';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb as closeShellDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  closeDialogueHostsForProject,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  readNativeChapterProjectDocument,
  readNativeChapterWorldSource,
} from '../../main/runtime/nativeChapterSourceReceipt';
import type { PiNativeOperationRoleConfig } from '@closure/shared-contracts';

const projects: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  seam.runtime = undefined;
  seam.held = false;
  seam.handle.mockClear();
  setTaskSlotResolver(undefined);
  __clearDurableRunBridgeForTest();
  closeShellDb();
  if (process.env.HOME) rmBestEffort(join(process.env.HOME, '.closure', 'data'));
  for (const path of projects.splice(0)) {
    await closeDialogueHostsForProject(path);
    closeDb(path);
    rmBestEffort(path);
  }
});
const answer: GenerateFn = async (_messages, system) => ({
  finishReason: 'stop',
  content: JSON.stringify(
    system.includes('规划审核')
      ? { verdict: 'pass', summary: '原卡可写', findings: [] }
      : system.includes('路由判决')
        ? { decision: 'escalate_user', reason: '需作者审核' }
        : system.includes('Reader-Audit') || system.includes('审核')
          ? { verdict: 'pass', summary: '完整', dimensions: [], reasons: [] }
          : { title: '原任务', text: '主角抵达旧港。', wordCount: 2800, chapterId: 'ep1' },
  ),
});
async function cold() {
  const path = mkdtempSync(join(tmpdir(), 'native-chapter-ipc-'));
  projects.push(path);
  allowPath(path);
  seam.userData = join(path, '.test-appdata');
  const projectId = ensureProject({
    name: 'Owned IPC source',
    type: 'novel',
    localFingerprint: path,
    path,
  }).projectId;
  writeFileSync(
    join(path, 'project.yaml'),
    JSON.stringify({
      meta: { id: 'durable-work-fixture', project_id: projectId, theme: 'Owned IPC source' },
      novel: { chapters: [] },
    }),
  );
  let primaryCalls = 0;
  const first = await openDurableNativeWorkflow(path, async (messages, system, tools, signal) => {
    if (messages.some((m) => m.role === 'user' && m.content === 'Attach primary session')) {
      primaryCalls++;
      if (primaryCalls === 1)
        return {
          finishReason: 'tool_use',
          content: '',
          toolCalls: [{ id: 'wb-grant', name: 'grant_execution', arguments: '{}' }],
        };
      return { finishReason: 'stop', content: 'Granted.' };
    }
    return answer(messages, system, tools, signal);
  });
  closers.push(first.close);
  const parent = first.runtime.createSession({
    projectPath: path,
    agentName: 'creative-director',
    mode: 'readonly',
  });
  const attached = await first.host.ports.runNativeTurn(
    {
      projectPath: path,
      sessionId: parent.id,
      requestId: 'owned-ipc-primary',
      modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
      userContent: 'Attach primary session',
      permissionMode: 'discussion',
      tools: [
        {
          id: 'grant_execution',
          description: 'Grant execution authority',
          parametersJson: { type: 'object', properties: {} },
        },
      ],
      maxRounds: 2,
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async () => {
      const wbInitial = await first.host.ports.readNativeWorkbench!({
        projectPath: path,
        sessionId: parent.id,
      });
      const wbScope = {
        taskId: 'owned-ipc-primary',
        goal: 'Resume paused chapter chain',
        targets: [{ domain: 'chapter' as const, id: 'ep1' }],
        toolIds: ['write_chapter'],
        termination: { kind: 'continuing' as const, condition: 'Until chapter chain resumes' },
      };
      const wbAsked = await first.host.ports.requestNativeWorkbenchExecution!({
        projectPath: path,
        sessionId: parent.id,
        id: 'owned-ipc-resume-q',
        text: 'Allow chapter chain resume?',
        scope: wbScope,
        expectedRevision: wbInitial!.revision,
      });
      await first.host.ports.answerNativeWorkbenchExecution!({
        projectPath: path,
        sessionId: parent.id,
        id: 'owned-ipc-resume-a',
        questionId: 'owned-ipc-resume-q',
        text: 'Allow resume.',
        allow: true,
        scope: wbScope,
        expectedRevision: wbAsked.revision,
      });
      return { output: 'Granted' };
    },
  );
  expect(attached.status).toBe('completed');
  const artifacts = {
    scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
    chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Keep exact original source' } },
    settings_context: 'Frozen',
    promise_registry: { promises: [], beats: [], version: 0 },
  };
  const candidates = first.runtime.captureChapterRoleToolCandidates('suggest');
  const roles: Record<string, PiNativeOperationRoleConfig> = {};
  for (const slot of [
    'dispatch',
    'review-judge',
    'route-judge',
    'plan-review',
    'multi-review',
    'revision-guard',
    'extraction',
    'writer-draft',
    'writer-selfcheck',
  ] as const) {
    roles[slot] = {
      slot,
      toolCandidates: candidates[slot] ?? [],
      permissionMode: 'suggest',
      maxRounds: 50,
    };
  }
  roles.director = {
    slot: 'dispatch',
    toolCandidates: candidates.director,
    permissionMode: 'suggest',
    maxRounds: 50,
  };
  roles['chain-mutation'] = {
    slot: 'dispatch',
    toolCandidates: candidates['chain-mutation'],
    permissionMode: 'suggest',
    maxRounds: 50,
  };
  const capture = captureNativeOperation(
    { projectPath: path, roles, runPlan: { planId: 'owned-cold-workflow' } },
    () => ({ ceilingTokens: 1_000_000 }),
  );
  await first.runtime.prepareChapterOperation(parent.id, artifacts, {
    capture,
    basis: {
      version: 1,
      project: readNativeChapterProjectDocument(path),
      style: { state: 'absent' },
      world: { state: 'present', projectId, ...readNativeChapterWorldSource(projectId) },
      priorChapters: [],
    },
  });
  const paused = await first.runtime.runChapterChain(parent.id, artifacts, {
    mode: { pauseStages: ['brief'], escalateMode: 'ask' },
  });
  expect(paused.status, JSON.stringify(paused)).toBe('paused');
  await first.close();
  closers.pop();
  evictSession(parent.id);
  let modelCalls = 0;
  const second = await openDurableNativeWorkflow(
    path,
    async (...args) => {
      modelCalls++;
      return answer(...args);
    },
    new RunStateStore(),
  );
  closers.push(second.close);
  seam.runtime = second.runtime;
  const sentEvents: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  const fakeWin = {
    webContents: {
      send: (channel: string, payload: Record<string, unknown>) =>
        sentEvents.push({ channel, payload }),
    },
  };
  seam.handle.mockClear();
  registerClosureChainIpc(() => fakeWin as never);
  const handle = seam.handle.mock.calls.find(
    ([channel]) => channel === 'closure:resume-chapter-chain',
  )?.[1] as (
    _event: unknown,
    input: unknown,
  ) => Promise<{ status: string; runId?: string; errors?: string[] }>;
  expect(handle).toBeTypeOf('function');
  const db = new Database(join(path, '.closure', 'runtime', 'pi-durable.sqlite'));
  return { path, parent, paused, db, handle, sentEvents, modelCalls: () => modelCalls };
}

describe('actual resume IPC to cold native workflow', () => {
  const makeMainFrameEvent = () => {
    const mainFrame = {};
    return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
  };
  it('consumes the exact displayed run before a production Redo and persists the next real pause', async () => {
    const fixture = await cold();
    try {
      const oldAttempts = fixture.db
        .prepare('SELECT attempt_id,status,outcome_json FROM closure_pi_attempts')
        .all();
      const input = {
        projectPath: fixture.path,
        sessionId: fixture.parent.id,
        action: 'redo',
        expectedRunId: fixture.paused.runId,
        feedback: '保持旧港目标，重新审核任务卡',
      };
      const event = makeMainFrameEvent();
      const result = await fixture.handle(event, input);
      expect(result.status, JSON.stringify(result)).toBe('paused');
      expect(result.runId).not.toBe(fixture.paused.runId);
      expect(fixture.modelCalls()).toBeGreaterThan(0);
      const current = fixture.db
        .prepare('SELECT run_id,status FROM closure_pi_chapter_current WHERE parent_session_id=?')
        .get(fixture.parent.id);
      expect(current).toEqual({ run_id: result.runId, status: 'paused' });
      for (const attempt of oldAttempts as Array<{ attempt_id: string }>)
        expect(
          fixture.db
            .prepare(
              'SELECT attempt_id,status,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
            )
            .get(attempt.attempt_id),
        ).toEqual(attempt);
      const calls = fixture.modelCalls();
      const stale = await fixture.handle(event, input);
      expect(stale.status).toBe('error');
      expect(stale.errors?.join(' ')).toContain('run-mismatch');
      expect(fixture.modelCalls()).toBe(calls);
      expect(seam.held).toBe(false);
    } finally {
      fixture.db.close();
    }
  });
  it.each(['foreign-run', 'missing-run'] as const)(
    'refuses %s at the real handler without a successor or checkpoint mutation',
    async (kind) => {
      const fixture = await cold();
      try {
        const old = fixture.db.prepare('SELECT * FROM closure_pi_chapter_current').all();
        const count = fixture.db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get();
        const result = await fixture.handle(makeMainFrameEvent(), {
          projectPath: fixture.path,
          sessionId: fixture.parent.id,
          action: 'redo',
          feedback: 'No new source',
          ...(kind === 'foreign-run' ? { expectedRunId: 'foreign-run' } : {}),
        });
        expect(result.status).toBe('error');
        expect(result.errors?.join(' ')).toContain(
          kind === 'foreign-run' ? 'run-mismatch' : 'expected-run-required',
        );
        expect(fixture.modelCalls()).toBe(0);
        expect(fixture.db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()).toEqual(
          count,
        );
        expect(fixture.db.prepare('SELECT * FROM closure_pi_chapter_current').all()).toEqual(old);
        expect(seam.held).toBe(false);
      } finally {
        fixture.db.close();
      }
    },
  );

  it('resumes a resumable draft-writer-agent error checkpoint via action=continue and emits sentinel metadata on refusal', async () => {
    const fixture = await cold();
    try {
      const row = fixture.db
        .prepare(
          'SELECT snapshot_json, operation_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=?',
        )
        .get(fixture.parent.id, fixture.paused.runId) as {
        snapshot_json: string;
        operation_json: string;
      };
      const baseSnap = JSON.parse(row.snapshot_json) as Record<string, unknown>;
      const draftErrorSnap = {
        ...baseSnap,
        status: 'error',
        resumable: true,
        currentNodeId: 'draft-writer-agent',
        failedNodeId: 'draft-writer-agent',
        completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
        errors: ['draft-writer-agent failed: upstream stream disconnected'],
      };
      const { canonicalJsonHash } = await import('@closure/shell-core/core/storeRuntimeCore');
      const errHash = canonicalJsonHash(draftErrorSnap as never);
      fixture.db
        .prepare(
          'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?, snapshot_hash=? WHERE parent_session_id=? AND run_id=?',
        )
        .run(JSON.stringify(draftErrorSnap), errHash, fixture.parent.id, fixture.paused.runId);
      fixture.db
        .prepare(
          'UPDATE closure_pi_chapter_current SET snapshot_hash=?, status=? WHERE parent_session_id=? AND run_id=?',
        )
        .run(errHash, 'paused', fixture.parent.id, fixture.paused.runId);

      const resumed = await fixture.handle(makeMainFrameEvent(), {
        projectPath: fixture.path,
        sessionId: fixture.parent.id,
        action: 'continue',
        expectedRunId: fixture.paused.runId,
      });
      expect(resumed.status, JSON.stringify(resumed)).not.toBe('error');
      expect(fixture.modelCalls()).toBeGreaterThan(0);

      // Now verify terminal unrecoverable error refusal emits sentinel metadata with resumable:false.
      const fatalFixture = await cold();
      try {
        const fRow = fatalFixture.db
          .prepare(
            'SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=?',
          )
          .get(fatalFixture.parent.id, fatalFixture.paused.runId) as { snapshot_json: string };
        const fSnap = {
          ...(JSON.parse(fRow.snapshot_json) as Record<string, unknown>),
          status: 'error',
          resumable: true,
          currentNodeId: 'draft-writer-agent',
          failedNodeId: 'draft-writer-agent',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
          errors: ['native-chapter-checkpoint-terminal'],
        };
        const fHash = canonicalJsonHash(fSnap as never);
        fatalFixture.db
          .prepare(
            'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?, snapshot_hash=? WHERE parent_session_id=? AND run_id=?',
          )
          .run(JSON.stringify(fSnap), fHash, fatalFixture.parent.id, fatalFixture.paused.runId);
        fatalFixture.db
          .prepare(
            'UPDATE closure_pi_chapter_current SET snapshot_hash=?, status=? WHERE parent_session_id=? AND run_id=?',
          )
          .run(fHash, 'paused', fatalFixture.parent.id, fatalFixture.paused.runId);
        const refused = await fatalFixture.handle(makeMainFrameEvent(), {
          projectPath: fatalFixture.path,
          sessionId: fatalFixture.parent.id,
          action: 'continue',
          expectedRunId: fatalFixture.paused.runId,
        });
        expect(refused.status).toBe('error');
        const sentinel = fatalFixture.sentEvents.find(
          (e) =>
            e.channel === 'agent:stream-event' &&
            e.payload.type === 'chain-node-done' &&
            (e.payload.data as { nodeId?: string; status?: string })?.nodeId === '__chain_run__' &&
            (e.payload.data as { status?: string })?.status === 'error',
        );
        expect((sentinel?.payload.data as { metadata?: unknown })?.metadata).toEqual({
          resumable: false,
          failedNodeId: 'draft-writer-agent',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
        });
      } finally {
        fatalFixture.db.close();
      }
    } finally {
      fixture.db.close();
    }
  });

  it('restores resume effective permissionMode Fail-Closed and rejects unqualified summary calls', async () => {
    const restoredCalls: Array<{ id: string; mode: string }> = [];
    const discussionRes = resolveResumeEffectivePermissionMode('/work/novel', 'sess-1', {
      getSession: () => ({ permissionMode: 'discussion', capabilityMode: 'standard' }),
      setSessionPermissionMode: (id, mode) => restoredCalls.push({ id, mode }),
    });
    expect(discussionRes.permissionMode).toBe('execution');
    expect(restoredCalls).toEqual([{ id: 'sess-1', mode: 'execution' }]);

    const missingRes = resolveResumeEffectivePermissionMode('/work/novel', 'sess-2', {
      getSession: () => undefined,
    });
    expect(missingRes.permissionMode).toBe('execution');

    const readonlyCalls: string[] = [];
    const readonlyRes = resolveResumeEffectivePermissionMode('/work/novel', 'sess-ro', {
      getSession: () => ({ permissionMode: 'readonly', capabilityMode: 'readonly' }),
      setSessionPermissionMode: (id) => readonlyCalls.push(id),
    });
    expect(readonlyRes.permissionMode).toBe('readonly');
    expect(readonlyCalls).toEqual([]);

    const sandboxRes = resolveResumeEffectivePermissionMode(
      join('/work', 'showcase-sandbox', 'magical-girl-rice-shower'),
      'sess-sb',
      {
        getSession: () => ({ permissionMode: 'discussion', capabilityMode: 'standard' }),
        setSessionPermissionMode: (id) => readonlyCalls.push(id),
      },
    );
    expect(sandboxRes.permissionMode).toBe('discussion');
    expect(readonlyCalls).toEqual([]);

    // Outside an active chapter-summary-node scope, materialize_chapter_summary MUST fail closed.
    await expect(
      createChapterSummaryQualifier({
        projectDir: '/work/novel',
        sessionId: 'sess-1',
        params: { episodeId: 'ep-1' },
        abort: new AbortController().signal,
        nativeTurnReference: { sessionId: 'child-1', originalRequestId: 'child-req-1' },
        nativeDialoguePorts,
      }),
    ).rejects.toThrow('workbench-summary-current-chain-required');
  });
});
