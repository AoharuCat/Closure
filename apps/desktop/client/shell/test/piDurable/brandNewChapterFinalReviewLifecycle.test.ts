import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import { setTaskSlotResolver, __clearDurableRunBridgeForTest } from '@closure/desktop-agent';
import { enhancedGenerationConfigSchema } from '@closure/shared-contracts';
import { readCurrentChapterReview } from '@closure/pi-runtime-host/runtime/piDurable/currentChapterReview';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb as closeShellDb } from '@closure/storage-engine/db';
import { loadProject } from '../../main/sync';
import { openDurableNativeWorkflow } from '../durableGatewayNativeWorkflowFixture';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import { writeChapterTool } from '../../../../agent/src/tool/write-chapter';
import {
  closeDialogueHostsForProject,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { rmBestEffort } from './piDurableFixture';
import {
  buildChainRoles,
  createTwoEpisodeProjectWithOnlyCh1,
  makeLeaderAndChainResponder,
} from './brandNewChapterFinalReviewFixture';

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
  CHAIN_RUN_LEASE_ID: 'brand-new-final-review',
  clearSessionUserStopped: () => {},
  registerStreamAbortController: () => {},
  unregisterStreamAbortController: () => {},
  setChainRunStubSession: () => {},
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'durable-chapter-fixture',
        name: 'Owned responder',
        protocol: 'openai-compatible',
        baseUrl: 'https://durable-chapter.invalid/v1',
        apiKey: 'synthetic-only',
        models: [
          { id: 'bounded-chapter', alias: 'Owned chapter', capability: 'text', enabled: true },
        ],
      },
    ],
    enhancedGeneration: enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      manualEnabled: false,
    }),
  }),
}));

import { registerClosureChainIpc } from '../../main/ipc/closureChainIpc';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  seam.runtime = undefined;
  seam.held = false;
  seam.handle.mockClear();
  setTaskSlotResolver(undefined);
  __clearDurableRunBridgeForTest();
  closeShellDb();
  for (const dir of tempDirs.splice(0)) {
    await closeDialogueHostsForProject(dir);
    revokePath(dir);
    closeDb(dir);
    rmBestEffort(dir);
  }
});

async function runBrandNewPausedTurn(
  routeDecision: 'accept_as_truth' | 'escalate_user',
  options?: { readonly preTriggerWorkbenchEffect?: boolean },
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `brand-new-${routeDecision}-`)));
  tempDirs.push(dir);
  allowPath(dir);
  seam.userData = join(dir, '.test-appdata');
  createTwoEpisodeProjectWithOnlyCh1(dir);

  const writeArgs = {
    episodeId: 'ep-2',
    checkpointProfile: 'final_review',
    postWriteMode: 'compact_budgeted',
    chapterBrief: {
      goal: '夜袭渡口与停机',
      conflict: '高度差狙击压制',
      beats: ['油罐起火', '强启超载', '泥岸藏炉'],
    },
  };
  const fixture = await openDurableNativeWorkflow(
    dir,
    makeLeaderAndChainResponder(routeDecision, writeArgs),
  );
  closers.push(fixture.close);
  seam.runtime = fixture.runtime;

  const parent = fixture.runtime.createSession({
    projectPath: dir,
    agentName: 'creative-director',
    mode: 'discussion',
  });
  const roles = buildChainRoles(fixture.runtime);
  const abort = new AbortController().signal;
  const rcChoices = [
    {
      episodeId: 'ep-2',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'author' as const,
      },
    },
  ];
  let writeToolOutput: { output: string; metadata?: Record<string, unknown> } | undefined;

  const opCapture = captureNativeOperation(
    { projectPath: dir, roles, runPlan: { planId: 'brand-new-ch2-plan' } },
    () => ({ ceilingTokens: 1_000_000 }),
  );
  captureNativeOrdinarySource(opCapture, dir);
  const turn = await fixture.host.ports.runNativeTurn(
    {
      projectPath: dir,
      sessionId: parent.id,
      requestId: 'leader-write-ch2',
      modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
      systemPrompt: 'Owned final-review parent',
      userContent: '按终稿确认模式写第2章',
      operationCapture: opCapture,
      permissionMode: 'discussion',
      tools: [
        { id: 'ask_author', description: 'Select scope', parametersJson: { type: 'object' } },
        { id: 'write_chapter', description: 'Write chapter', parametersJson: { type: 'object' } },
      ],
      maxRounds: 4,
      abort,
      onEvent: () => undefined,
    },
    async (call) => {
      const op = { projectPath: dir, sessionId: parent.id, originalRequestId: 'leader-write-ch2' };
      const occ = {
        kind: 'live-tool' as const,
        sourceMessageId: call.sourceMessageId!,
        callId: call.callId,
        callIndex: call.callIndex!,
        toolName: call.toolName,
      };
      const ports = fixture.host.ports;
      if (call.toolName === 'ask_author') {
        const wbInit = await ports.readNativeWorkbench!({ projectPath: dir, sessionId: parent.id });
        const scope = {
          taskId: 'leader-write-ch2',
          goal: 'Write and accept brand-new 第02章',
          targets: [
            { domain: 'chapter' as const, id: '第02章' },
            { domain: 'derived' as const, id: 'ep-2' },
            { domain: 'field' as const, id: 'story_decisions' },
          ],
          toolIds: [
            'write_chapter',
            'accept_chapter_candidate',
            'chapter_write',
            'story_sync_apply',
            'write_world_events',
            'promise_ledger_update',
            'arc_ledger_update',
            'record_episode_mentions',
          ],
          termination: { kind: 'continuing' as const, condition: 'Until ch2 accepted' },
        };
        const asked = await ports.requestNativeWorkbenchExecution!({
          projectPath: dir,
          sessionId: parent.id,
          id: 'wb-q-ch2',
          text: 'Allow?',
          scope,
          expectedRevision: wbInit!.revision,
        });
        await ports.answerNativeWorkbenchExecution!({
          projectPath: dir,
          sessionId: parent.id,
          id: 'wb-a-ch2',
          questionId: 'wb-q-ch2',
          text: 'Allow',
          allow: true,
          scope,
          expectedRevision: asked.revision,
        });
        const rcQ = await ports.publishNativeReadContextQuestion!({
          operation: op,
          toolOccurrence: occ,
          params: call.args,
          questionId: 'read-context:brand-new-ch2',
          choices: rcChoices,
        });
        const answer = { kind: 'candidate' as const, index: 0, text: rcQ.candidates[0].headline };
        await ports.answerNativeReadContextQuestion!({
          projectPath: dir,
          sessionId: parent.id,
          ref: rcQ.ref,
          answer,
        });
        return { output: 'Selected ep-2 read context', metadata: { authorAnswer: answer } };
      }
      if (options?.preTriggerWorkbenchEffect) {
        await ports.prepareNativeWorkbenchEffect!({
          projectPath: dir,
          sessionId: parent.id,
          originalRequestId: 'leader-write-ch2',
          effect: {
            taskId: 'leader-write-ch2',
            toolId: 'write_chapter',
            targets: [{ domain: 'chapter', id: '第02章' }],
          },
        });
      }
      writeToolOutput = await writeChapterTool.execute(writeArgs as never, {
        sessionId: parent.id,
        projectPath: dir,
        abort,
        skillExecutor: fixture.runtime,
        nativeTurnReference: {
          sessionId: parent.id,
          originalRequestId: 'leader-write-ch2',
          toolOccurrence: occ,
        },
      });
      return { output: writeToolOutput.output, metadata: writeToolOutput.metadata };
    },
  );
  expect(turn.status).toBe('completed');
  expect(writeToolOutput?.output, JSON.stringify(writeToolOutput)).toContain('paused');
  return { dir, fixture, parent };
}

function getResumeHandler() {
  seam.handle.mockClear();
  registerClosureChainIpc(() => null);
  const resumeHandler = seam.handle.mock.calls.find(
    ([ch]) => ch === 'closure:resume-chapter-chain',
  )?.[1] as (event: unknown, input: unknown) => Promise<Record<string, unknown>>;
  expect(resumeHandler).toBeTypeOf('function');
  const mainFrame = {};
  const mainEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  return { resumeHandler, mainEvent };
}

describe('brand-new chapter final_review pause readback & accept lifecycle', () => {
  it('restores paused brand-new final_review chapter via readCurrentChapterReview and lands it cleanly on action=accept', async () => {
    const { dir, fixture, parent } = await runBrandNewPausedTurn('accept_as_truth');
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(false);

    const reviewRead = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id });
    expect(reviewRead.unavailable).toBeNull();
    expect(reviewRead.review).toMatchObject({
      projectPath: dir,
      sessionId: parent.id,
      chapterId: '第02章',
      episodeId: 'ep-2',
      summary: {
        pausedStage: 'final',
        draftContent: expect.stringContaining('夜袭渡口的火光照亮河岸'),
        reviewSummary: { verdict: 'pass' },
      },
    });
    const pausedRunId = reviewRead.review!.runId;
    const dbPath = join(dir, '.closure', 'runtime', 'pi-durable.sqlite');

    const accepted = await invokeAccept(dir, parent.id, pausedRunId);
    expect(accepted).toMatchObject({ status: 'completed', chapterPersisted: true });
    expect(accepted.errors ?? []).toEqual([]);

    const ch2Path = join(dir, 'chapters', '第02章.md');
    expect(existsSync(ch2Path)).toBe(true);
    const ch2Content = readFileSync(ch2Path, 'utf8');
    expect(ch2Content).toContain('order: 1');
    expect(ch2Content).toContain('# 第02章');
    expect(ch2Content).toContain('夜袭渡口的火光照亮河岸');
    expect((ch2Content.match(/^---$/gm) ?? []).length).toBe(2);
    expect((ch2Content.match(/^# 第02章$/gm) ?? []).length).toBe(1);

    const ch2Meta = loadProject(dir)!.novel?.chapters.find((c) => c.id === '第02章');
    expect(ch2Meta).toMatchObject({ sort_order: 1, episodeRefs: expect.arrayContaining(['ep-2']) });

    expect(readCurrentRow(dir, parent.id)).toEqual({ status: 'terminal', claim_id: null });
    const dbAfter = new Database(dbPath, { readonly: true });
    try {
      const runningRows = dbAfter
        .prepare(
          'SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? ORDER BY revision ASC',
        )
        .all(parent.id, pausedRunId) as Array<{ snapshot_json: string }>;
      const preExtractRunning = runningRows
        .map(
          (r) =>
            JSON.parse(r.snapshot_json) as { status?: string; artifacts?: Record<string, unknown> },
        )
        .find((s) => s.status === 'running' && s.artifacts?.native_manual_pre_extraction_landing);
      expect(preExtractRunning?.artifacts?.chapter_accept).toBeDefined();
      expect(preExtractRunning?.artifacts?.native_manual_pre_extraction_landing).toMatchObject({
        result: { metadata: { type: 'workbench-chapter-landed', applied: true } },
      });
    } finally {
      dbAfter.close();
    }
    expect(readCurrentChapterReview({ projectPath: dir, sessionId: parent.id })).toEqual({
      review: null,
      unavailable: null,
    });
    evictSession(parent.id);
  }, 60_000);

  it('refuses action=accept on escalate_user pause without consuming closure_pi_chapter_current', async () => {
    const { dir, parent } = await runBrandNewPausedTurn('escalate_user');
    const reviewRead = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id });
    expect(reviewRead.unavailable).toBeNull();
    expect(reviewRead.review?.chapterId).toBe('第02章');
    const res = await invokeAccept(dir, parent.id, reviewRead.review!.runId);
    expect(res.status, JSON.stringify(res)).toBe('error');
    expect(res.chapterPersisted).not.toBe(true);
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(false);
    expect(readCurrentRow(dir, parent.id)).toEqual({ status: 'paused', claim_id: null });
    evictSession(parent.id);
  }, 60_000);

  it('reports chapterPersisted=true when persistClaimedChapterSnapshotRunning fails after F1a landing', async () => {
    const { dir, fixture, parent } = await runBrandNewPausedTurn('accept_as_truth');
    const pausedRunId = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id }).review!
      .runId;
    vi.spyOn(fixture.runtime, 'persistClaimedChapterSnapshotRunning').mockRejectedValueOnce(
      new Error('simulated-running-persist-failure'),
    );
    const res = await invokeAccept(dir, parent.id, pausedRunId);
    expect(res).toMatchObject({
      status: 'error',
      chapterPersisted: true,
      derivationStale: true,
      chapterId: '第02章',
    });
    expect(res.chapter_accept).toBeDefined();
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(true);
    evictSession(parent.id);
  }, 60_000);

  it('reopens closed leader workbench checkpoint during active chapter resume, seals post-image, and refuses reopen outside resume', async () => {
    const { dir, fixture, parent } = await runBrandNewPausedTurn('accept_as_truth', {
      preTriggerWorkbenchEffect: true,
    });
    const beforeCkpt = readWorkbenchCheckpointRow(dir, 'leader-write-ch2');
    expect(beforeCkpt?.status).toBe('completed');
    expect(beforeCkpt?.preOid).toBeTruthy();

    // Reverse security check: outside an active chapter resume (pointer is still paused),
    // prepareNativeWorkbenchEffect on the closed leader turn MUST still be refused.
    await expect(
      fixture.host.ports.prepareNativeWorkbenchEffect!({
        projectPath: dir,
        sessionId: parent.id,
        originalRequestId: 'leader-write-ch2',
        effect: {
          taskId: 'leader-write-ch2',
          toolId: 'accept_chapter_candidate',
          targets: [{ domain: 'chapter', id: '第02章' }],
        },
      }),
    ).rejects.toMatchObject({
      phase: 'pre',
      effect: 'none',
      cause: expect.objectContaining({ message: 'workbench-checkpoint-operation-closed' }),
    });

    const reviewRead = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id });
    const pausedRunId = reviewRead.review!.runId;
    // Verify E-stage write tools also pass prepareNativeWorkbenchEffect during the active running resume segment.
    const origPersistRunning = fixture.runtime.persistClaimedChapterSnapshotRunning.bind(
      fixture.runtime,
    );
    let eStagePreparePassed = false;
    vi.spyOn(fixture.runtime, 'persistClaimedChapterSnapshotRunning').mockImplementationOnce(
      async (sid, snap) => {
        await origPersistRunning(sid, snap);
        await nativeDialoguePorts.prepareNativeWorkbenchEffect!({
          projectPath: dir,
          sessionId: parent.id,
          originalRequestId: 'leader-write-ch2',
          effect: {
            taskId: 'leader-write-ch2',
            toolId: 'write_world_events',
            targets: [{ domain: 'derived', id: 'ep-2' }],
          },
        });
        eStagePreparePassed = true;
      },
    );
    const accepted = await invokeAccept(dir, parent.id, pausedRunId);
    expect(accepted).toMatchObject({ status: 'completed', chapterPersisted: true });
    expect(accepted.errors ?? []).toEqual([]);
    expect(eStagePreparePassed).toBe(true);
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(true);

    // After resume finishes, workbench checkpoint must be sealed back to completed with a fresh postOid.
    const afterCkpt = readWorkbenchCheckpointRow(dir, 'leader-write-ch2');
    expect(afterCkpt?.status).toBe('completed');
    expect(afterCkpt?.postOid).toBeTruthy();

    // Reverse security check after terminal completion: reopen MUST be refused again.
    await expect(
      fixture.host.ports.prepareNativeWorkbenchEffect!({
        projectPath: dir,
        sessionId: parent.id,
        originalRequestId: 'leader-write-ch2',
        effect: {
          taskId: 'leader-write-ch2',
          toolId: 'accept_chapter_candidate',
          targets: [{ domain: 'chapter', id: '第02章' }],
        },
      }),
    ).rejects.toMatchObject({
      phase: 'pre',
      effect: 'none',
      cause: expect.objectContaining({ message: 'workbench-checkpoint-operation-closed' }),
    });
    evictSession(parent.id);
  }, 60_000);

  it('rolls back consumed chapter checkpoint to paused on zero-side-effect pre-write failure so a second accept succeeds', async () => {
    const { dir, fixture, parent } = await runBrandNewPausedTurn('accept_as_truth', {
      preTriggerWorkbenchEffect: true,
    });
    const pausedRunId = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id }).review!
      .runId;

    vi.spyOn(nativeDialoguePorts, 'prepareNativeWorkbenchEffect').mockRejectedValueOnce(
      new Error('simulated-pre-write-failure'),
    );

    const firstAttempt = await invokeAccept(dir, parent.id, pausedRunId);
    expect(firstAttempt.status).toBe('error');
    expect(firstAttempt.chapterPersisted).not.toBe(true);
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(false);

    // Claim must be rolled back atomically to paused so the pause card and retry remain available.
    expect(readCurrentRow(dir, parent.id)).toEqual({ status: 'paused', claim_id: null });
    expect(readCurrentChapterReview({ projectPath: dir, sessionId: parent.id }).review?.runId).toBe(
      pausedRunId,
    );

    const secondAttempt = await invokeAccept(dir, parent.id, pausedRunId);
    expect(secondAttempt).toMatchObject({ status: 'completed', chapterPersisted: true });
    expect(secondAttempt.errors ?? []).toEqual([]);
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(true);
    expect(readCurrentRow(dir, parent.id)).toEqual({ status: 'terminal', claim_id: null });
    expect(readWorkbenchCheckpointRow(dir, 'leader-write-ch2')?.status).toBe('completed');
    evictSession(parent.id);
  }, 60_000);

  it('rolls back consumed checkpoint when non-accept redo resume throws before first persist so a subsequent resume succeeds', async () => {
    const { dir, fixture, parent } = await runBrandNewPausedTurn('accept_as_truth', {
      preTriggerWorkbenchEffect: true,
    });
    const pausedRunId = readCurrentChapterReview({ projectPath: dir, sessionId: parent.id }).review!
      .runId;
    const { resumeHandler, mainEvent } = getResumeHandler();

    vi.spyOn(fixture.runtime, 'dispatchSubagent').mockRejectedValueOnce(
      new Error('simulated-pre-persist-redo-failure'),
    );
    const failedRedo = await resumeHandler(mainEvent, {
      projectPath: dir,
      sessionId: parent.id,
      expectedRunId: pausedRunId,
      chapterId: '第02章',
      action: 'redo',
      feedback: '补强冲突节奏',
    });
    expect(failedRedo.status).toBe('error');
    expect(readCurrentRow(dir, parent.id)).toEqual({ status: 'paused', claim_id: null });

    const secondResume = await invokeAccept(dir, parent.id, pausedRunId);
    expect(secondResume).toMatchObject({ status: 'completed', chapterPersisted: true });
    expect(existsSync(join(dir, 'chapters', '第02章.md'))).toBe(true);
    evictSession(parent.id);
  }, 60_000);
});

function readWorkbenchCheckpointRow(dir: string, requestId: string) {
  const db = new Database(join(dir, '.closure', 'runtime', 'pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const row = db
      .prepare('SELECT record_json FROM closure_pi_workbench_checkpoints WHERE request_id=?')
      .get(requestId) as { record_json: string } | undefined;
    return row
      ? (JSON.parse(row.record_json) as { status: string; preOid?: string; postOid?: string })
      : undefined;
  } finally {
    db.close();
  }
}

async function invokeAccept(projectPath: string, sessionId: string, expectedRunId: string) {
  const { resumeHandler, mainEvent } = getResumeHandler();
  return resumeHandler(mainEvent, {
    projectPath,
    sessionId,
    expectedRunId,
    chapterId: '第02章',
    action: 'accept',
  });
}

function readCurrentRow(dir: string, parentId: string) {
  const db = new Database(join(dir, '.closure', 'runtime', 'pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return db
      .prepare('SELECT status, claim_id FROM closure_pi_chapter_current WHERE parent_session_id=?')
      .get(parentId) as { status: string; claim_id: string | null };
  } finally {
    db.close();
  }
}
