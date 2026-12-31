import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LeaderMilestoneEventPayload } from '@closure/shared-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeStreamEvent } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

type ProviderGenerate = typeof import('../src/provider/ipc-provider').generate;

function makeMilestone(
  overrides: Partial<LeaderMilestoneEventPayload> & {
    runId: string;
    eventKind: LeaderMilestoneEventPayload['eventKind'];
    dedupeKey: string;
  },
): LeaderMilestoneEventPayload {
  return {
    revision: 0,
    title: `Milestone ${overrides.eventKind}`,
    digest: `Digest for ${overrides.eventKind}`,
    severity: 'warning',
    createdAtMs: Date.now(),
    ...overrides,
  };
}

describe('Deep Inquiry wakeup suppression gate & queue coalescing (Layers 2 & 3)', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-di-wake-dedup-'));
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    const { __clearPendingLeaderWakeupsForTest } = await import(
      '../src/runtime/workflow/leaderWakeupQueue'
    );
    __clearPendingLeaderWakeupsForTest();
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  it('(b) two parallel gates on same (sessionId, runId) trigger only 1 Leader wake while 2nd still emits milestone for yellow strip', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: '已收到第一道安检门，等待主人拍板。',
      finishReason: 'stop',
    }));
    const emitted: RuntimeStreamEvent[] = [];
    const runtime = createWorkflowRuntime({
      generate,
      onRuntimeEvent: (_sid, ev) => emitted.push(ev),
    });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'execution',
    });

    const m1 = makeMilestone({
      runId: 'inq-parallel-2',
      eventKind: 'awaiting_author_focus',
      nodeId: 'node-gate-1',
      dedupeKey: 'deep-inquiry:awaiting_author_focus:inq-parallel-2:node-gate-1:prompt-1001',
      title: '安检门 1：异步联邦算力网',
      digest: '节点 1 触碰锁定设定',
    });
    const m2 = makeMilestone({
      runId: 'inq-parallel-2',
      eventKind: 'awaiting_author_focus',
      nodeId: 'node-gate-2',
      dedupeKey: 'deep-inquiry:awaiting_author_focus:inq-parallel-2:node-gate-2:prompt-1002',
      title: '安检门 2：日常互嵌结构',
      digest: '节点 2 触碰锁定设定',
    });

    await runtime.notifyLeaderEvent(session.id, {
      kind: 'bg_completed_event',
      dedupeKey: m1.dedupeKey,
      bgInfo: {
        taskId: m1.runId,
        role: 'deep-inquiry',
        childSessionId: m1.runId,
        digest: m1.digest,
      },
      milestone: m1,
      notifyMode: 'wake',
      userContent: '[系统里程碑] 安检门 1 待拍板',
    });
    await runtime.notifyLeaderEvent(session.id, {
      kind: 'bg_completed_event',
      dedupeKey: m2.dedupeKey,
      bgInfo: {
        taskId: m2.runId,
        role: 'deep-inquiry',
        childSessionId: m2.runId,
        digest: m2.digest,
      },
      milestone: m2,
      notifyMode: 'wake',
      userContent: '[系统里程碑] 安检门 2 待拍板',
    });

    // Only 1 LLM wake turn!
    expect(generate).toHaveBeenCalledTimes(1);
    const wakeMessages = runtime
      .getSession(session.id)!
      .messages.filter((m) => m.kind === 'bg_completed_event');
    expect(wakeMessages).toHaveLength(1);
    expect(wakeMessages[0]!.content).toContain('安检门 1');

    // Both milestones were emitted so the top yellow strip refreshes silently for gate 2!
    const milestoneEvents = emitted.filter((ev) => ev.type === 'inquiry_milestone');
    expect(milestoneEvents).toHaveLength(2);
    expect(
      milestoneEvents.map(
        (ev) => (ev as Extract<RuntimeStreamEvent, { type: 'inquiry_milestone' }>).data.nodeId,
      ),
    ).toEqual(['node-gate-1', 'node-gate-2']);
  });

  it('(c) ordinary author message or deep_inquiry_decide runtime hook resets suppression gate so next gate wakes normally', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: 'ok',
      finishReason: 'stop',
    }));
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'execution',
    });

    const sendGate = async (nodeId: string, ts: number) => {
      const m = makeMilestone({
        runId: 'inq-reset-flow',
        eventKind: 'awaiting_author_focus',
        nodeId,
        dedupeKey: `deep-inquiry:awaiting_author_focus:inq-reset-flow:${nodeId}:prompt-${ts}`,
        title: `待拍板 ${nodeId}`,
        digest: `摘要 ${nodeId}`,
      });
      await runtime.notifyLeaderEvent(session.id, {
        kind: 'bg_completed_event',
        dedupeKey: m.dedupeKey,
        bgInfo: {
          taskId: m.runId,
          role: 'deep-inquiry',
          childSessionId: m.runId,
          digest: m.digest,
        },
        milestone: m,
        notifyMode: 'wake',
        userContent: `[系统里程碑] ${nodeId} 待拍板`,
      });
    };

    // Gate 1 wakes (call #1); Gate 2 suppressed
    await sendGate('node-1', 100);
    await sendGate('node-2', 200);
    expect(generate).toHaveBeenCalledTimes(1);

    // Author sends ordinary message (call #2) -> resets gate!
    await runtime.sendMessage({
      sessionId: session.id,
      content: '批准 node-1，继续推演',
      abortSignal: new AbortController().signal,
    });
    expect(generate).toHaveBeenCalledTimes(2);

    // Gate 3 wakes normally (call #3); Gate 4 suppressed
    await sendGate('node-3', 300);
    await sendGate('node-4', 400);
    expect(generate).toHaveBeenCalledTimes(3);

    // deep_inquiry_decide resets gate via runtime hook -> Gate 5 wakes normally (call #4)!
    const resetFn = (
      runtime as typeof runtime & {
        resetAwaitingAuthorWakeGate?: (input: { runId?: string; reason?: string }) => number;
      }
    ).resetAwaitingAuthorWakeGate;
    expect(typeof resetFn).toBe('function');
    expect(resetFn!({ runId: 'inq-reset-flow', reason: 'deep_inquiry_decide' })).toBe(1);

    await sendGate('node-5', 500);
    expect(generate).toHaveBeenCalledTimes(4);
  });

  it('(d) 2-4 queued Deep Inquiry milestones coalesce unconditionally on drain into 1 wake using dedicated milestone template', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    let releaseLeader!: () => void;
    const leaderGate = new Promise<void>((resolve) => {
      releaseLeader = resolve;
    });
    const generate = vi.fn<ProviderGenerate>(async (messages) => {
      const isAuthorTurn = (messages as Array<{ content: string }>).some((m) =>
        m.content.includes('正在推进主对话'),
      );
      if (isAuthorTurn) await leaderGate;
      return { content: '汇总完毕', finishReason: 'stop' };
    });
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'execution',
    });

    // Hold leader session busy on an active author turn
    const authorTurn = runtime.sendMessage({
      sessionId: session.id,
      content: '正在推进主对话',
      abortSignal: new AbortController().signal,
    });
    await vi.waitFor(
      () => {
        expect(runtime.getSession(session.id)!.status).toBe('running');
      },
      { timeout: 5000 },
    );

    // Queue 3 Deep Inquiry milestones (well below BG_WAKE_QUEUE_CAP = 5!) across distinct runs/kinds
    const queuedMilestones: LeaderMilestoneEventPayload[] = [
      makeMilestone({
        runId: 'inq-batch-a',
        eventKind: 'awaiting_author_focus',
        nodeId: 'node-a1',
        dedupeKey: 'deep-inquiry:awaiting_author_focus:inq-batch-a:node-a1:prompt-1',
        title: '支线 A 待拍板',
        digest: 'A 触碰锁定设定',
      }),
      makeMilestone({
        runId: 'inq-batch-b',
        eventKind: 'budget_or_error_alert',
        nodeId: 'node-b1',
        dedupeKey: 'deep-inquiry:budget_or_error_alert:inq-batch-b:node-b1:rev0',
        title: '支线 B 预算预警',
        digest: 'B 达到软上限',
      }),
      makeMilestone({
        runId: 'inq-batch-c',
        eventKind: 'run_completed',
        dedupeKey: 'deep-inquiry:inq-batch-c',
        title: '推演 C 已收敛完成',
        digest: 'C 生成 4 条候选结论',
      }),
    ];

    for (const m of queuedMilestones) {
      await runtime.notifyLeaderEvent(session.id, {
        kind: 'bg_completed_event',
        dedupeKey: m.dedupeKey,
        bgInfo: {
          taskId: m.runId,
          role: 'deep-inquiry',
          childSessionId: m.runId,
          digest: m.digest,
        },
        milestone: m,
        notifyMode: 'wake',
        userContent: `[单条里程碑] ${m.title}`,
      });
    }

    // Release author turn -> drainBgWakeQueue must coalesce all 3 into ONE single wake turn!
    releaseLeader();
    await authorTurn;
    await vi.waitFor(
      () => {
        expect(generate).toHaveBeenCalledTimes(2); // 1 author turn + 1 coalesced wake turn
      },
      { timeout: 5000 },
    );

    const wakeMsgs = runtime
      .getSession(session.id)!
      .messages.filter((m) => m.kind === 'bg_completed_event');
    expect(wakeMsgs).toHaveLength(1);
    const content = wakeMsgs[0]!.content;
    expect(content).toContain('[深度推演里程碑汇总 · 系统回注]');
    expect(content).toContain('共 3 条');
    expect(content).toContain('inq-batch-a');
    expect(content).toContain('inq-batch-b');
    expect(content).toContain('inq-batch-c');
    expect(content).toContain('deep_inquiry_decide');
    expect(content).not.toContain('bg_task_result(taskId=');
  });

  it('(e) run_completed and budget_or_error_alert are never suppressed by awaiting-author gate and run_completed clears the gate', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { isAwaitingAuthorWakeGateArmed } = await import(
      '../src/runtime/workflow/leaderWakeupQueue'
    );
    const generate = vi.fn<ProviderGenerate>(async () => ({
      content: '已汇报',
      finishReason: 'stop',
    }));
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'execution',
    });

    // 1. awaiting_author_focus arms gate (call #1)
    const mAwait = makeMilestone({
      runId: 'inq-terminal-exempt',
      eventKind: 'awaiting_author_focus',
      nodeId: 'node-1',
      dedupeKey: 'deep-inquiry:awaiting_author_focus:inq-terminal-exempt:node-1:prompt-1',
    });
    await runtime.notifyLeaderEvent(session.id, {
      kind: 'bg_completed_event',
      dedupeKey: mAwait.dedupeKey,
      bgInfo: {
        taskId: mAwait.runId,
        role: 'deep-inquiry',
        childSessionId: mAwait.runId,
        digest: 'd1',
      },
      milestone: mAwait,
      notifyMode: 'wake',
      userContent: 'gate 1',
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(isAwaitingAuthorWakeGateArmed(session.id, 'inq-terminal-exempt')).toBe(true);

    // 2. budget_or_error_alert is NOT suppressed (call #2)
    const mBudget = makeMilestone({
      runId: 'inq-terminal-exempt',
      eventKind: 'budget_or_error_alert',
      dedupeKey: 'deep-inquiry:budget_or_error_alert:inq-terminal-exempt:root:rev1',
    });
    await runtime.notifyLeaderEvent(session.id, {
      kind: 'bg_completed_event',
      dedupeKey: mBudget.dedupeKey,
      bgInfo: {
        taskId: mBudget.runId,
        role: 'deep-inquiry',
        childSessionId: mBudget.runId,
        digest: 'budget',
      },
      milestone: mBudget,
      notifyMode: 'wake',
      userContent: 'budget alert',
    });
    expect(generate).toHaveBeenCalledTimes(2);

    // 3. run_completed is NOT suppressed (call #3) AND clears the armed gate!
    const mDone = makeMilestone({
      runId: 'inq-terminal-exempt',
      eventKind: 'run_completed',
      dedupeKey: 'deep-inquiry:inq-terminal-exempt',
    });
    await runtime.notifyLeaderEvent(session.id, {
      kind: 'bg_completed_event',
      dedupeKey: mDone.dedupeKey,
      bgInfo: {
        taskId: mDone.runId,
        role: 'deep-inquiry',
        childSessionId: mDone.runId,
        digest: 'done',
      },
      milestone: mDone,
      notifyMode: 'wake',
      userContent: 'run completed',
    });
    expect(generate).toHaveBeenCalledTimes(3);
    expect(isAwaitingAuthorWakeGateArmed(session.id, 'inq-terminal-exempt')).toBe(false);
  });

  it('(f) mixed overflow (4 ordinary subagents + 2 Deep Inquiry milestones) preserves 100% of ordinary subagent receipts and coalesces DI cleanly', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    let releaseLeader!: () => void;
    const leaderGate = new Promise<void>((resolve) => {
      releaseLeader = resolve;
    });
    const generate = vi.fn<ProviderGenerate>(async (messages) => {
      const isAuthorTurn = (messages as Array<{ content: string }>).some((m) =>
        m.content.includes('主会话正在写作'),
      );
      if (isAuthorTurn) await leaderGate;
      return { content: '汇报完毕', finishReason: 'stop' };
    });
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      permissionMode: 'execution',
    });

    const authorTurn = runtime.sendMessage({
      sessionId: session.id,
      content: '主会话正在写作',
      abortSignal: new AbortController().signal,
    });
    await vi.waitFor(
      () => {
        expect(runtime.getSession(session.id)!.status).toBe('running');
      },
      { timeout: 5000 },
    );

    // Enqueue in the exact mixed-head order that triggers overflow with 3 regular + 1 DI in headSlice:
    // [reg_1, reg_2, reg_3, DI_1, reg_4] + DI_2 -> must NEVER drop reg_1..reg_3 or reg_4!
    const sendRegular = async (taskId: string, label: string) => {
      await runtime.notifyLeaderEvent(session.id, {
        kind: 'bg_completed_event',
        dedupeKey: taskId,
        bgInfo: { taskId, role: 'researcher', childSessionId: `child-${taskId}`, digest: label },
        userContent: `[后台任务完成事件 · 系统回注] ${taskId} ${label}`,
      });
    };
    const sendDi = async (runId: string, title: string) => {
      const m = makeMilestone({
        runId,
        eventKind: 'run_completed',
        dedupeKey: `deep-inquiry:${runId}`,
        title,
        digest: `${title} 摘要`,
      });
      await runtime.notifyLeaderEvent(session.id, {
        kind: 'bg_completed_event',
        dedupeKey: m.dedupeKey,
        bgInfo: { taskId: runId, role: 'deep-inquiry', childSessionId: runId, digest: m.digest },
        milestone: m,
        notifyMode: 'wake',
        userContent: `[单条里程碑] ${title}`,
      });
    };

    await sendRegular('bg_reg_1', '普通子代理一');
    await sendRegular('bg_reg_2', '普通子代理二');
    await sendRegular('bg_reg_3', '普通子代理三');
    await sendDi('inq-mix-1', '深度推演一完成');
    await sendRegular('bg_reg_4', '普通子代理四');
    await sendDi('inq-mix-2', '深度推演二完成');

    releaseLeader();
    await authorTurn;

    // Queue drains cleanly into 3 wake turns: [regularAgg(reg1..reg3), diAgg(DI_1+DI_2), reg_4]
    await vi.waitFor(
      () => {
        expect(generate).toHaveBeenCalledTimes(1 + 3);
      },
      { timeout: 5000 },
    );

    const wakeMsgs = runtime
      .getSession(session.id)!
      .messages.filter((m) => m.kind === 'bg_completed_event')
      .map((m) => m.content);
    expect(wakeMsgs).toHaveLength(3);

    const combined = wakeMsgs.join('\n---\n');
    // 100% conservation of all 4 ordinary subagent receipts AND both DI runs
    for (const id of ['bg_reg_1', 'bg_reg_2', 'bg_reg_3', 'bg_reg_4', 'inq-mix-1', 'inq-mix-2']) {
      expect(combined).toContain(id);
    }
    const diWakeMsg = wakeMsgs.find((msg) => msg.includes('[深度推演里程碑汇总 · 系统回注]'));
    expect(diWakeMsg).toBeDefined();
    expect(diWakeMsg).toContain('inq-mix-1');
    expect(diWakeMsg).toContain('inq-mix-2');
    expect(diWakeMsg).not.toContain('bg_task_result(taskId=');

    const regAggMsg = wakeMsgs.find((msg) => msg.includes('共 3 条合并'));
    expect(regAggMsg).toBeDefined();
    expect(regAggMsg).toContain('bg_reg_1');
    expect(regAggMsg).toContain('bg_reg_2');
    expect(regAggMsg).toContain('bg_reg_3');
    expect(regAggMsg).not.toContain('inq-mix-1');
  });
});
