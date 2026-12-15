import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeStreamEvent } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

type ProviderGenerate = typeof import('../src/provider/ipc-provider').generate;

function writeMinimalBatchProject(projectPath: string): void {
  writeFileSync(
    path.join(projectPath, 'project.yaml'),
    JSON.stringify({
      name: 'WorkStateTest',
      scene_graph: {
        nodes: [
          {
            id: 's1',
            lineTags: ['main'],
            episodeId: 'ep0',
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'core-anchor',
          },
        ],
        edges: [],
        lines: [{ id: 'main', name: '主线' }],
        version: 0,
        updatedBy: 'user',
      },
      episode_outlines: [{ id: 'ep0', index: 0, title: '第0章' }],
      novel: { chapters: [{ id: 'ch-0', title: 'c0', sort_order: 0, sections: [] }] },
    }),
    'utf-8',
  );
}

describe('Project Work-State Tail Note, Cross-Session Takeover & Deferred Wakeup Queue', () => {
  let projectPath = '';
  let otherProjectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-workstate-a-'));
    otherProjectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-workstate-b-'));
  });

  afterEach(async () => {
    const { __clearPendingLeaderWakeupsForTest } = await import(
      '../src/runtime/workflow/leaderWakeupQueue'
    );
    __clearPendingLeaderWakeupsForTest();
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    getBgTaskRegistry().__clearForTest();
    const { clearActiveBatchStamp } = await import('../src/tool/batch-state');
    clearActiveBatchStamp(projectPath);
    clearActiveBatchStamp(otherProjectPath);
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    closeDb(otherProjectPath);
    rmBestEffort(projectPath);
    rmBestEffort(otherProjectPath);
    vi.resetModules();
  });

  it('injects getProjectWorkStateSummary into tail session_state_note without altering static prefix and deduplicates via SHA-256', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const summaryText = '【全项目实时工作态势】深度推演 run_99 有待合并分支；拆书任务进行中。';
    const getProjectWorkStateSummary = vi.fn(async () => summaryText);
    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: '收到',
      finishReason: 'stop',
    }));

    const runtime = createWorkflowRuntime({ generate, getProjectWorkStateSummary });
    const s1 = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    await runtime.sendMessage({
      sessionId: s1.id,
      content: '现在项目进展如何？',
      abortSignal: new AbortController().signal,
    });

    expect(getProjectWorkStateSummary).toHaveBeenCalledWith(projectPath, s1.id);
    const firstSystem = generate.mock.calls[0]?.[1] as string;
    expect(firstSystem).not.toContain('run_99');

    const notesAfterTurn1 = runtime
      .getSession(s1.id)!
      .messages.filter((m) => m.kind === 'session_state_note');
    expect(notesAfterTurn1).toHaveLength(1);
    expect(notesAfterTurn1[0]!.content).toContain('<session_state readonly="true">');
    expect(notesAfterTurn1[0]!.content).toContain(summaryText);

    // Same work state on turn 2 -> SHA-256 deduplication prevents duplicate note
    await runtime.sendMessage({
      sessionId: s1.id,
      content: '继续下一步',
      abortSignal: new AbortController().signal,
    });
    const notesAfterTurn2 = runtime
      .getSession(s1.id)!
      .messages.filter((m) => m.kind === 'session_state_note');
    expect(notesAfterTurn2).toHaveLength(1);
    expect(generate.mock.calls[1]?.[1]).toBe(firstSystem);
  });

  it('surfaces cross-session running/unclaimed/failed BgTasks and foreign active batch read-only notice in session_state_note', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { getBgTaskRegistry, saveBgTaskRecords } = await import('../src/runtime/bgTasks');
    const { saveBatchRuns } = await import('../src/tool/batch-state');

    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: '收到',
      finishReason: 'stop',
    }));
    const runtime = createWorkflowRuntime({ generate });
    const oldSession = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
    });
    const newSession = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
    });

    saveBgTaskRecords(projectPath, [
      {
        taskId: 'bg_peer_done',
        parentSessionId: oldSession.id,
        childSessionId: 'child_peer_done',
        role: 'researcher',
        projectPath,
        promptDigest: '旧会话已完成待领考据',
        status: 'completed',
        startedAt: 1000,
        updatedAt: 2000,
        notify: 'wake',
      },
      {
        taskId: 'bg_peer_failed',
        parentSessionId: oldSession.id,
        childSessionId: 'child_peer_failed',
        role: 'researcher',
        projectPath,
        promptDigest: '旧会话失败可续跑任务',
        status: 'failed',
        error: 'network reset',
        startedAt: 1000,
        updatedAt: 2500,
        autoResumeCount: 0,
        notify: 'toast',
      },
    ]);
    getBgTaskRegistry().hydrateProject(projectPath);

    saveBatchRuns(projectPath, [
      {
        batchId: 'batch-foreign-note',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        orderedSceneIds: ['s1', 's2', 's3'],
        doneSceneIds: ['s1'],
        gear: 'smart',
        status: 'running',
        chapterMap: { s1: 'ch-0', s2: 'ch-1', s3: 'ch-1' },
        sessionId: oldSession.id,
      },
    ]);

    await runtime.sendMessage({
      sessionId: newSession.id,
      content: '查看当前项目工作态',
      abortSignal: new AbortController().signal,
    });

    const note = runtime
      .getSession(newSession.id)!
      .messages.filter((m) => m.kind === 'session_state_note')
      .at(-1)!.content;

    expect(note).toContain('bg_peer_done');
    expect(note).toContain('bg_peer_failed');
    expect(note).toContain(`[来自旧会话 ${oldSession.id.slice(0, 12)}]`);
    expect(note).toContain('batch-foreign-note');
    expect(note).toContain('takeover: true');
    expect(note).not.toContain('## 批量写作协议');
  });

  it('supports cross-session BgTask status/cancel/claim within same project, blocks cross-project & child, and rebinds parentSessionId on bg_task_resume', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    const { bgTaskCancelTool, bgTaskResumeTool, bgTasksStatusTool } = await import(
      '../src/tool/bg-task-tools'
    );

    let failFirstRun = true;
    let releaseRunningTask!: () => void;
    const generate = vi.fn<ProviderGenerate>(async (messages, _system, _tools, abortSignal) => {
      const joined = (messages as Array<{ content: string }>).map((m) => m.content).join('\n');
      if (joined.includes('可取消长任务')) {
        await new Promise<void>((resolve, reject) => {
          releaseRunningTask = resolve;
          abortSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            {
              once: true,
            },
          );
        });
        return { content: 'never', finishReason: 'stop' };
      }
      if (joined.includes('需接管续跑任务') && failFirstRun) {
        failFirstRun = false;
        throw new Error('transient upstream timeout');
      }
      return { content: '接管续跑完成产出', finishReason: 'stop' };
    });

    const runtimeEvents: Array<{ sessionId: string; event: RuntimeStreamEvent }> = [];
    const runtime = createWorkflowRuntime({
      generate,
      onRuntimeEvent: (sessionId, event) => runtimeEvents.push({ sessionId, event }),
    });
    const s1 = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });
    const s2 = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });
    const otherProjSession = runtime.createSession({
      agentName: 'writer',
      projectPath: otherProjectPath,
      mode: 'execution',
    });

    const registry = getBgTaskRegistry();

    // 1. Cross-session cancel of running task in same project succeeds; child & other project blocked
    const cancelHandle = runtime.runSubagentBackground(s1.id, 'researcher', '可取消长任务', {
      notify: 'toast',
    });
    await vi.waitFor(() => expect(releaseRunningTask).toBeDefined(), { timeout: 10_000 });

    const childCancel = await bgTaskCancelTool.execute(
      { taskId: cancelHandle.taskId },
      { sessionId: cancelHandle.childSessionId, projectPath, abort: new AbortController().signal },
    );
    expect(childCancel.metadata).toMatchObject({ ok: false, reason: 'not-found' });

    const foreignCancel = await bgTaskCancelTool.execute(
      { taskId: cancelHandle.taskId },
      {
        sessionId: otherProjSession.id,
        projectPath: otherProjectPath,
        abort: new AbortController().signal,
      },
    );
    expect(foreignCancel.metadata).toMatchObject({ ok: false, reason: 'not-found' });

    const peerCancel = await bgTaskCancelTool.execute(
      { taskId: cancelHandle.taskId },
      { sessionId: s2.id, projectPath, abort: new AbortController().signal },
    );
    expect(peerCancel.metadata).toMatchObject({ ok: true, taskId: cancelHandle.taskId });
    await vi.waitFor(() => expect(registry.get(cancelHandle.taskId)?.status).toBe('aborted'), {
      timeout: 10_000,
    });

    // 2. S1 dispatches a wake task that fails -> S2 resumes via bg_task_resume -> parentSessionId rebounds to S2 (memory + disk) and wake routes to S2!
    const resumeHandle = runtime.runSubagentBackground(s1.id, 'researcher', '需接管续跑任务', {
      notify: 'wake',
    });
    await vi.waitFor(() => expect(registry.get(resumeHandle.taskId)?.status).toBe('failed'), {
      timeout: 10_000,
    });

    // S2 inspects project scope explicitly
    const statusProject = await bgTasksStatusTool.execute(
      { scope: 'project' },
      { sessionId: s2.id, projectPath, abort: new AbortController().signal },
    );
    expect(statusProject.output).toContain(resumeHandle.taskId);
    expect(statusProject.metadata).toMatchObject({ scope: 'project' });

    // S2 resumes the failed task from S1
    const resumed = await bgTaskResumeTool.execute(
      { taskId: resumeHandle.taskId },
      {
        sessionId: s2.id,
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: runtime,
      },
    );
    expect(resumed.metadata).toMatchObject({ ok: true });
    expect(registry.get(resumeHandle.taskId)?.parentSessionId).toBe(s2.id);

    // Persisted bg-tasks.json reflects rebound parentSessionId = S2
    const diskJson = JSON.parse(
      readFileSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'bg-tasks.json'), 'utf-8'),
    ) as Array<{ taskId: string; parentSessionId: string }>;
    expect(diskJson.find((r) => r.taskId === resumeHandle.taskId)?.parentSessionId).toBe(s2.id);

    // Completion wake routes to S2 (not S1)
    await vi.waitFor(
      () => {
        const s2Msgs = runtime.getSession(s2.id)!.messages;
        expect(
          s2Msgs.some(
            (m) => m.kind === 'bg_completed_event' && m.content.includes(resumeHandle.taskId),
          ),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );
    expect(
      runtimeEvents.some(
        (e) =>
          e.sessionId === s2.id &&
          e.event.type === 'bg-update' &&
          e.event.data.taskId === resumeHandle.taskId &&
          e.event.data.status === 'completed',
      ),
    ).toBe(true);
  });

  it('reloads evicted wakeup target session via resolveOrLoadSessionForWakeup and defers project_run_active wakeups until drainPendingLeaderWakeupsForProject', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { evictSession, loadSession } = await import('../src/agent/session');
    const { drainPendingLeaderWakeupsForProject } = await import('../src/index');
    const { __listPendingLeaderWakeupsForTest } = await import(
      '../src/runtime/workflow/leaderWakeupQueue'
    );

    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: '汇报完毕',
      finishReason: 'stop',
    }));
    let blockWithProjectLease = true;
    const deliveredContents: Array<{ sessionId: string; content: string }> = [];

    const resolveOrLoadSessionForWakeup = vi.fn(async (targetSid: string, projPath: string) => {
      const loaded = loadSession(targetSid, projPath);
      return loaded ? loaded.id : null;
    });

    const runtime = createWorkflowRuntime({
      generate,
      resolveOrLoadSessionForWakeup,
      runLeaderEventTurn: async (turn) => {
        if (blockWithProjectLease) {
          throw new Error('project_run_active|heldBy=other-active-session');
        }
        await turn.executeStream();
        deliveredContents.push({ sessionId: turn.sessionId, content: turn.content });
      },
    });

    const s1 = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });
    // Evict S1 from memory so notifyLeaderEvent must invoke resolveOrLoadSessionForWakeup
    evictSession(s1.id);
    expect(runtime.getSession(s1.id)).toBeUndefined();

    // 1. Two distinct wakeups + 1 duplicate collide with project_run_active -> deferred & deduped
    const ok1 = await runtime.notifyLeaderEvent(s1.id, {
      kind: 'bg_completed_event',
      userContent: '唤醒事件一',
      dedupeKey: 'wake-1',
      logMeta: { projectPath },
    });
    const ok1Dup = await runtime.notifyLeaderEvent(s1.id, {
      kind: 'bg_completed_event',
      userContent: '唤醒事件一重复',
      dedupeKey: 'wake-1',
      logMeta: { projectPath },
    });
    const ok2 = await runtime.notifyLeaderEvent(s1.id, {
      kind: 'bg_completed_event',
      userContent: '唤醒事件二',
      dedupeKey: 'wake-2',
      projectPath,
    });

    expect(ok1).toBe(false);
    expect(ok1Dup).toBe(false);
    expect(ok2).toBe(false);
    expect(resolveOrLoadSessionForWakeup).toHaveBeenCalledWith(s1.id, projectPath);
    expect(__listPendingLeaderWakeupsForTest(projectPath)).toHaveLength(2);

    // 2. Release lease -> first drain replays ONLY 1 item (wake-1), leaving wake-2 queued
    blockWithProjectLease = false;
    drainPendingLeaderWakeupsForProject(projectPath);
    await vi.waitFor(
      () => {
        expect(deliveredContents).toHaveLength(1);
      },
      { timeout: 10_000 },
    );
    expect(deliveredContents[0]).toEqual({ sessionId: s1.id, content: '唤醒事件一' });
    expect(__listPendingLeaderWakeupsForTest(projectPath)).toHaveLength(1);

    // 3. Next lease release drains wake-2
    drainPendingLeaderWakeupsForProject(projectPath);
    await vi.waitFor(
      () => {
        expect(deliveredContents).toHaveLength(2);
      },
      { timeout: 10_000 },
    );
    expect(deliveredContents[1]).toEqual({ sessionId: s1.id, content: '唤醒事件二' });
    expect(__listPendingLeaderWakeupsForTest(projectPath)).toHaveLength(0);
  });

  it('enforces per-project wakeup queue cap (20) and skips cancelled or expired wakeups during drain', async () => {
    const {
      MAX_PENDING_LEADER_WAKEUPS_PER_PROJECT,
      PENDING_LEADER_WAKEUP_TTL_MS,
      __listPendingLeaderWakeupsForTest,
      drainPendingLeaderWakeupsForProject,
      enqueuePendingLeaderWakeup,
    } = await import('../src/runtime/workflow/leaderWakeupQueue');
    const { getBgTaskRegistry, saveBgTaskRecords } = await import('../src/runtime/bgTasks');

    expect(MAX_PENDING_LEADER_WAKEUPS_PER_PROJECT).toBe(20);
    saveBgTaskRecords(projectPath, [
      {
        taskId: 'bg_aborted_skip',
        parentSessionId: 's1',
        childSessionId: 'c1',
        role: 'researcher',
        projectPath,
        promptDigest: 'cancelled',
        status: 'aborted',
        startedAt: 1,
        updatedAt: 2,
        notify: 'wake',
      },
    ]);
    getBgTaskRegistry().hydrateProject(projectPath);

    const dispatched: string[] = [];
    const dispatch = async (_sid: string, ev: { dedupeKey: string }) => {
      dispatched.push(ev.dedupeKey);
      return true;
    };

    // Enqueue 22 items -> oldest 2 dropped, cap 20 retained
    for (let i = 1; i <= 22; i += 1) {
      enqueuePendingLeaderWakeup({
        targetSessionId: 's1',
        projectPath,
        dedupeKey: `cap-${i}`,
        event: { kind: 'bg_completed_event', userContent: `u-${i}`, dedupeKey: `cap-${i}` },
        enqueuedAt: Date.now(),
        dispatch,
      });
    }
    const afterCap = __listPendingLeaderWakeupsForTest(projectPath);
    expect(afterCap).toHaveLength(20);
    expect(afterCap[0]!.dedupeKey).toBe('cap-3');
    expect(afterCap.at(-1)!.dedupeKey).toBe('cap-22');

    // Separate bucket: expired + aborted skipped, first live entry dispatched
    enqueuePendingLeaderWakeup({
      targetSessionId: 's1',
      projectPath: otherProjectPath,
      dedupeKey: 'expired-1',
      event: { kind: 'bg_completed_event', userContent: 'old', dedupeKey: 'expired-1' },
      enqueuedAt: Date.now() - PENDING_LEADER_WAKEUP_TTL_MS - 10_000,
      dispatch,
    });
    enqueuePendingLeaderWakeup({
      targetSessionId: 's1',
      projectPath: otherProjectPath,
      dedupeKey: 'aborted-1',
      event: {
        kind: 'bg_completed_event',
        userContent: 'cancelled',
        dedupeKey: 'aborted-1',
        bgInfo: {
          taskId: 'bg_aborted_skip',
          role: 'researcher',
          childSessionId: 'c1',
          digest: 'x',
        },
      },
      enqueuedAt: Date.now(),
      dispatch,
    });
    enqueuePendingLeaderWakeup({
      targetSessionId: 's1',
      projectPath: otherProjectPath,
      dedupeKey: 'live-valid-1',
      event: { kind: 'bg_completed_event', userContent: 'ok', dedupeKey: 'live-valid-1' },
      enqueuedAt: Date.now(),
      dispatch,
    });

    drainPendingLeaderWakeupsForProject(otherProjectPath);
    await vi.waitFor(() => expect(dispatched).toEqual(['live-valid-1']), { timeout: 10_000 });
    expect(__listPendingLeaderWakeupsForTest(otherProjectPath)).toHaveLength(0);
  });

  it('supports cross-session batch_status read-only inspection and explicit takeover on batch_status & end_batch', async () => {
    writeMinimalBatchProject(projectPath);
    const { createSession, updateSessionPermissionMode } = await import('../src/agent/session');
    const { batchStatusTool, endBatchTool, startBatchTool } = await import(
      '../src/tool/batch-tools'
    );
    const { findActiveBatchRunForProject, loadBatchRuns } = await import('../src/tool/batch-state');

    const s1 = createSession({ agentName: 'writer', projectPath, permissionMode: 'auto' });
    const s2 = createSession({ agentName: 'writer', projectPath, permissionMode: 'auto' });
    const s3 = createSession({ agentName: 'writer', projectPath, permissionMode: 'auto' });
    updateSessionPermissionMode(s1.id, 'execution');
    updateSessionPermissionMode(s2.id, 'execution');
    updateSessionPermissionMode(s3.id, 'execution');

    await startBatchTool.execute(
      { lineTag: 'main' },
      { sessionId: s1.id, projectPath, abort: new AbortController().signal },
    );

    const activeProj = findActiveBatchRunForProject(projectPath);
    expect(activeProj?.sessionId).toBe(s1.id);

    // 1. S2 inspects read-only without takeover -> sees batch, owner stays S1
    const readonlyStatus = await batchStatusTool.execute(
      {},
      { sessionId: s2.id, projectPath, abort: new AbortController().signal },
    );
    expect(readonlyStatus.output).toContain('其他会话');
    expect(readonlyStatus.output).toContain('takeover: true');
    expect(readonlyStatus.metadata).toMatchObject({
      ownedByOtherSession: true,
      ownerSessionId: s1.id,
    });
    expect(loadBatchRuns(projectPath)![0]!.sessionId).toBe(s1.id);

    // 2. S2 calls end_batch without takeover -> gentle refusal instructing takeover: true
    const refusedEnd = await endBatchTool.execute(
      { outcome: 'done' },
      { sessionId: s2.id, projectPath, abort: new AbortController().signal },
    );
    expect(refusedEnd.output).toContain('takeover: true');
    expect(refusedEnd.metadata).toMatchObject({
      ok: false,
      reason: 'owned-by-other-session',
      ownedByOtherSession: true,
      ownerSessionId: s1.id,
    });
    expect(refusedEnd.effectEvidence).toMatchObject({ applied: false, noEffect: true });

    // 3. S2 calls batch_status({ takeover: true }) -> rebinds owner to S2 atomically
    const takenOver = await batchStatusTool.execute(
      { takeover: true },
      { sessionId: s2.id, projectPath, abort: new AbortController().signal },
    );
    expect(takenOver.metadata).toMatchObject({ tookOverFromSessionId: s1.id });
    expect(loadBatchRuns(projectPath)![0]!.sessionId).toBe(s2.id);

    // 4. S3 calls end_batch({ outcome: 'done', takeover: true }) -> rebinds to S3 and closes cleanly
    const endedByS3 = await endBatchTool.execute(
      { outcome: 'done', takeover: true },
      { sessionId: s3.id, projectPath, abort: new AbortController().signal },
    );
    expect(endedByS3.effectEvidence).toMatchObject({ applied: true, verifiedBy: 'end_batch' });
    expect(endedByS3.metadata).toMatchObject({ tookOverFromSessionId: s2.id });
    const finalBatch = loadBatchRuns(projectPath)![0]!;
    expect(finalBatch.sessionId).toBe(s3.id);
    expect(finalBatch.status).toBe('done');
  });

  it('allows deep_inquiry_read without runId for project-wide listing mode', async () => {
    const { deepInquiryReadTool } = await import('../src/tool/deep-inquiry-tools');
    const { getCompactResidentToolDescription } = await import('../src/tool/progressiveDisclosure');

    expect(deepInquiryReadTool.parameters.safeParse({}).success).toBe(true);
    expect(deepInquiryReadTool.parameters.safeParse({ runId: '' }).success).toBe(true);
    expect(
      deepInquiryReadTool.parameters.safeParse({
        runId: 'run-123',
        includeApplyPlanCandidates: true,
      }).success,
    ).toBe(true);
    expect(deepInquiryReadTool.description.toLowerCase()).toContain('list all deep inquiry runs');
    expect(
      getCompactResidentToolDescription(
        'deep_inquiry_read',
        deepInquiryReadTool.description,
      ).toLowerCase(),
    ).toContain('omitted');
  });

  it('enforces Fail-Closed batch takeover/end_batch permission gates for discuss, discussion, suggest, missing, and child sessions', async () => {
    writeMinimalBatchProject(projectPath);
    const { createSession, updateSessionPermissionMode } = await import('../src/agent/session');
    const { batchStatusTool, endBatchTool, startBatchTool } = await import(
      '../src/tool/batch-tools'
    );
    const { loadBatchRuns } = await import('../src/tool/batch-state');

    const owner = createSession({ agentName: 'writer', projectPath, permissionMode: 'auto' });
    updateSessionPermissionMode(owner.id, 'execution');
    const discussSession = createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'execution',
      behaviorMode: 'discuss',
    });
    const discussionSession = createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'discussion',
    });
    const suggestSession = createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'suggest',
    });
    const childSession = createSession({
      agentName: 'researcher',
      projectPath,
      permissionMode: 'auto',
      sessionRole: 'child',
      parentId: owner.id,
    });
    updateSessionPermissionMode(childSession.id, 'execution');

    await startBatchTool.execute(
      { lineTag: 'main' },
      { sessionId: owner.id, projectPath, abort: new AbortController().signal },
    );
    const before = loadBatchRuns(projectPath)![0]!;
    expect(before.sessionId).toBe(owner.id);
    expect(before.status).toBe('running');

    for (const sid of [
      discussSession.id,
      discussionSession.id,
      suggestSession.id,
      'missing-session-id',
    ]) {
      const takeoverStatus = await batchStatusTool.execute(
        { takeover: true },
        { sessionId: sid, projectPath, abort: new AbortController().signal },
      );
      expect(takeoverStatus.metadata).toMatchObject({
        ok: false,
        reason: 'takeover-permission-denied',
      });

      const takeoverEnd = await endBatchTool.execute(
        { outcome: 'done', takeover: true },
        { sessionId: sid, projectPath, abort: new AbortController().signal },
      );
      expect(takeoverEnd.metadata).toMatchObject({
        ok: false,
        reason: 'readonly-or-discussion-mode',
      });
      expect(takeoverEnd.effectEvidence).toMatchObject({ applied: false, noEffect: true });
    }

    // Child sessions are forbidden from both foreign batch_status inspection/takeover and end_batch
    const childStatus = await batchStatusTool.execute(
      {},
      { sessionId: childSession.id, projectPath, abort: new AbortController().signal },
    );
    expect(childStatus.metadata).toMatchObject({ ok: false, reason: 'child-session-forbidden' });

    const childTakeover = await batchStatusTool.execute(
      { takeover: true },
      { sessionId: childSession.id, projectPath, abort: new AbortController().signal },
    );
    expect(childTakeover.metadata).toMatchObject({ ok: false, reason: 'child-session-forbidden' });

    const childEnd = await endBatchTool.execute(
      { outcome: 'done', takeover: true },
      { sessionId: childSession.id, projectPath, abort: new AbortController().signal },
    );
    expect(childEnd.metadata).toMatchObject({ ok: false, reason: 'child-session-forbidden' });
    expect(childEnd.effectEvidence).toMatchObject({ applied: false, noEffect: true });

    // Owner downgraded to suggest also cannot mutate via end_batch (Fail-Closed)
    owner.permissionMode = 'suggest';
    const ownerSuggestEnd = await endBatchTool.execute(
      { outcome: 'done' },
      { sessionId: owner.id, projectPath, abort: new AbortController().signal },
    );
    expect(ownerSuggestEnd.metadata).toMatchObject({
      ok: false,
      reason: 'readonly-or-discussion-mode',
    });
    expect(ownerSuggestEnd.effectEvidence).toMatchObject({ applied: false, noEffect: true });

    // batches.json remains untouched
    const after = loadBatchRuns(projectPath)![0]!;
    expect(after.sessionId).toBe(owner.id);
    expect(after.status).toBe('running');
  });

  it('reloads evicted session for notifyLeaderChainCompleted via payload.projectPath and defers when target is running', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { evictSession, loadSession } = await import('../src/agent/session');
    const { drainPendingLeaderWakeupsForProject } = await import('../src/index');
    const { __listPendingLeaderWakeupsForTest } = await import(
      '../src/runtime/workflow/leaderWakeupQueue'
    );

    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: '已收到写作链完成汇报',
      finishReason: 'stop',
    }));
    const delivered: Array<{ sessionId: string; content: string }> = [];
    const resolveOrLoadSessionForWakeup = vi.fn(async (targetSid: string, projPath: string) => {
      const loaded = loadSession(targetSid, projPath);
      return loaded ? loaded.id : null;
    });

    const runtime = createWorkflowRuntime({
      generate,
      resolveOrLoadSessionForWakeup,
      runLeaderEventTurn: async (turn) => {
        await turn.executeStream();
        delivered.push({ sessionId: turn.sessionId, content: turn.content });
      },
    });

    const s1 = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });
    evictSession(s1.id);
    expect(runtime.getSession(s1.id)).toBeUndefined();

    // 1. Evicted session reloaded via payload.projectPath
    const okEvicted = await runtime.notifyLeaderChainCompleted(s1.id, {
      runId: 'chain-run-evicted',
      chapterTitle: '第1章',
      routeDecision: 'publish',
      chapterPersisted: true,
      projectPath,
    });
    expect(okEvicted).toBe(true);
    expect(resolveOrLoadSessionForWakeup).toHaveBeenCalledWith(s1.id, projectPath);
    expect(delivered).toHaveLength(1);

    // 2. Running target defers chain_completed_event and delivers once idle + drained
    const liveS1 = runtime.getSession(s1.id)!;
    liveS1.status = 'running';
    const okWhileRunning = await runtime.notifyLeaderChainCompleted(s1.id, {
      runId: 'chain-run-deferred',
      chapterTitle: '第2章',
      routeDecision: 'publish',
      chapterPersisted: true,
      projectPath,
    });
    expect(okWhileRunning).toBe(false);
    expect(__listPendingLeaderWakeupsForTest(projectPath)).toHaveLength(1);

    liveS1.status = 'idle';
    drainPendingLeaderWakeupsForProject(projectPath);
    await vi.waitFor(
      () => {
        expect(delivered).toHaveLength(2);
      },
      { timeout: 10_000 },
    );
    expect(delivered[1]!.content).toContain('第2章');
    expect(__listPendingLeaderWakeupsForTest(projectPath)).toHaveLength(0);
  });

  it('blocks child sessions from bg_task_resume and preserves childSession.parentId when registry refuses resumeBgTask', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { evictSession, getSession, loadSession } = await import('../src/agent/session');
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    const { bgTaskResumeTool } = await import('../src/tool/bg-task-tools');

    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: '任务完成产出',
      finishReason: 'stop',
    }));
    const runtime = createWorkflowRuntime({ generate });
    const s1 = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });
    const s2 = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    const handle = runtime.runSubagentBackground(s1.id, 'researcher', '一次性完成任务', {
      notify: 'toast',
    });
    await vi.waitFor(
      () => expect(getBgTaskRegistry().get(handle.taskId)?.status).toBe('completed'),
      { timeout: 10_000 },
    );

    // 1. Child session invoking bg_task_resume is explicitly refused
    const childResume = await bgTaskResumeTool.execute(
      { taskId: handle.taskId },
      {
        sessionId: handle.childSessionId,
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: runtime,
      },
    );
    expect(childResume.metadata).toMatchObject({ ok: false, reason: 'child-session-forbidden' });

    // 2. Calling resumeBgTask with newParentSessionId on an already-completed task fails without mutating childSession.parentId
    const res = await runtime.resumeBgTask(handle.taskId, {
      newParentSessionId: s2.id,
    });
    expect(res.ok).toBe(false);
    expect(getSession(handle.childSessionId)?.parentId).toBe(s1.id);

    evictSession(handle.childSessionId);
    const reloadedChild = loadSession(handle.childSessionId, projectPath);
    expect(reloadedChild?.parentId).toBe(s1.id);
  });

  it('auto-advances wakeup drain on skipped_without_lease and stops without spinning on deferred_project_busy', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { drainPendingLeaderWakeupsForProject } = await import('../src/index');
    const { __listPendingLeaderWakeupsForTest } = await import(
      '../src/runtime/workflow/leaderWakeupQueue'
    );

    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: '已处理',
      finishReason: 'stop',
    }));
    let blockProjectBusy = true;
    let turnAttempts = 0;
    const delivered: string[] = [];

    const runtime = createWorkflowRuntime({
      generate,
      resolveOrLoadSessionForWakeup: async () => null,
      runLeaderEventTurn: async (turn) => {
        turnAttempts += 1;
        if (blockProjectBusy) {
          throw new Error('project_run_active|heldBy=active-session');
        }
        await turn.executeStream();
        delivered.push(turn.content);
      },
    });

    const liveSession = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
    });
    const ephemeralSession = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
    });

    // Both collide with project_run_active -> queued in order [ephemeral, live]
    await runtime.notifyLeaderEvent(ephemeralSession.id, {
      kind: 'bg_completed_event',
      userContent: '已删除会话的唤醒',
      dedupeKey: 'wake-deleted-first',
      projectPath,
    });
    await runtime.notifyLeaderEvent(liveSession.id, {
      kind: 'bg_completed_event',
      userContent: '存活会话的唤醒',
      dedupeKey: 'wake-live-second',
      projectPath,
    });
    expect(__listPendingLeaderWakeupsForTest(projectPath)).toHaveLength(2);

    // 1. While still project_run_active, draining once attempts head once, re-enqueues it, and stops (no spin!)
    const attemptsBeforeBusyDrain = turnAttempts;
    drainPendingLeaderWakeupsForProject(projectPath);
    await new Promise((r) => setTimeout(r, 40));
    expect(turnAttempts).toBe(attemptsBeforeBusyDrain + 1);
    expect(__listPendingLeaderWakeupsForTest(projectPath)).toHaveLength(2);

    // 2. Now evict ephemeralSession (unresolvable -> skipped_without_lease) and release project busy
    // Wait: after step 1 re-enqueued wake-deleted-first behind wake-live-second, let's ensure head is the unresolvable one!
    const { evictSession } = await import('../src/agent/session');
    evictSession(ephemeralSession.id);
    // Queue another unresolvable head scenario in otherProjectPath to deterministically test head=skipped -> tail=delivered
    const liveOther = runtime.createSession({
      agentName: 'writer',
      projectPath: otherProjectPath,
      mode: 'execution',
    });
    const goneOther = runtime.createSession({
      agentName: 'writer',
      projectPath: otherProjectPath,
      mode: 'execution',
    });
    await runtime.notifyLeaderEvent(goneOther.id, {
      kind: 'bg_completed_event',
      userContent: '队头已删',
      dedupeKey: 'other-head-gone',
      projectPath: otherProjectPath,
    });
    await runtime.notifyLeaderEvent(liveOther.id, {
      kind: 'bg_completed_event',
      userContent: '队尾存活需自动推进',
      dedupeKey: 'other-tail-live',
      projectPath: otherProjectPath,
    });
    evictSession(goneOther.id);

    blockProjectBusy = false;
    drainPendingLeaderWakeupsForProject(otherProjectPath);
    await vi.waitFor(
      () => {
        expect(delivered).toContain('队尾存活需自动推进');
      },
      { timeout: 10_000 },
    );
    expect(__listPendingLeaderWakeupsForTest(otherProjectPath)).toHaveLength(0);
  });
});
