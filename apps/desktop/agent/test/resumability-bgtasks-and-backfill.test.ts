import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../packages/shared-contracts/src/contracts/workspace-paths';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { GenerateResult } from '../src/provider/ipc-provider';

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

let mockWorldWriteTool: { execute: ReturnType<typeof vi.fn> } | undefined;
let mockMaterializeTool: { execute: ReturnType<typeof vi.fn> } | undefined;

vi.mock('../src/tool/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/tool/registry')>();
  const proxyRegistry = new Proxy(actual.registry, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return (id: string) => {
          if (id === 'write_world_events' && mockWorldWriteTool) return mockWorldWriteTool;
          if (id === 'materialize_chapter_summary' && mockMaterializeTool)
            return mockMaterializeTool;
          return target.get(id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    ...actual,
    registry: proxyRegistry,
  };
});

describe('Phase 1 Resumability — BgTaskRegistry, Leader auto-resume & Subagent receipt retention', () => {
  let projectPath = '';

  beforeEach(async () => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-bg-resume-'));
    mockWorldWriteTool = undefined;
    mockMaterializeTool = undefined;
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    getBgTaskRegistry().__clearForTest();
  });

  afterEach(async () => {
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    getBgTaskRegistry().__clearForTest();
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    const { rmBestEffort } = await import('./rmBestEffort');
    rmBestEffort(projectPath);
  });

  it('persists full prompt, reconciles interrupted tasks on crash, resumes from childSession history, and enforces leader circuit breaker (<2) & aborted guard', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    const { updateSessionPermissionMode } = await import('../src/agent/session');
    const { bgTaskResumeTool } = await import('../src/tool/bg-task-tools');

    let gateResolve!: () => void;
    let blockNextChildRun = true;
    let simulateProcessCrashAbort = false;
    let shouldFailChildRun = false;
    const childPromptsSeen: string[] = [];

    const generate = vi.fn<GenerateFn>(
      async (messages, _system, _tools, signal): Promise<GenerateResult> => {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        childPromptsSeen.push(lastUser);
        if (blockNextChildRun) {
          await new Promise<void>((resolve) => {
            gateResolve = resolve;
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        if (signal?.aborted || simulateProcessCrashAbort) {
          throw new DOMException('Aborted', 'AbortError');
        }
        if (shouldFailChildRun) {
          throw new Error('transient network timeout during bg research');
        }
        return { content: '后台考据完成：北境驿道共设七处烽燧。', finishReason: 'stop' };
      },
    );

    const runtime = createWorkflowRuntime({ generate });
    const parent = runtime.createSession({ agentName: 'writer', projectPath, mode: 'auto' });
    const fullLongPrompt = `请详细核查第1至第18章所有涉及北境驿道与烽燧传信的时间线细节：${'补充考据线索约束，确保不漏掉任何伏笔。'.repeat(12)}`;
    expect(fullLongPrompt.length).toBeGreaterThan(220);

    const handle = runtime.runSubagentBackground(parent.id, 'researcher', fullLongPrompt, {
      notify: 'toast',
    });

    // Verify full prompt (>120 chars) & autoResumeCount: 0 persisted to .closure/bg-tasks.json
    const bgMirrorPath = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'bg-tasks.json');
    expect(existsSync(bgMirrorPath)).toBe(true);
    const mirrorTasks = JSON.parse(readFileSync(bgMirrorPath, 'utf8')) as Array<{
      taskId: string;
      prompt?: string;
      promptDigest: string;
      autoResumeCount?: number;
    }>;
    const persistedTask = mirrorTasks.find((t) => t.taskId === handle.taskId)!;
    expect(persistedTask.prompt).toBe(fullLongPrompt);
    expect(persistedTask.promptDigest.length).toBe(120);
    expect(persistedTask.autoResumeCount).toBe(0);

    // Simulate process crash & restart: wait until the child run reaches the gate, then reset
    // the in-memory registry while bg-tasks.json still shows 'running', drain the pre-crash
    // in-memory runState slot deterministically, and reconcile on startup.
    await vi.waitFor(() => {
      expect(gateResolve).toBeTypeOf('function');
    });
    getBgTaskRegistry().__clearForTest();
    simulateProcessCrashAbort = true;
    blockNextChildRun = false;
    gateResolve();
    await vi.waitFor(() => {
      expect(runtime.getRunState(handle.childSessionId)?.status).not.toBe('running');
    });
    simulateProcessCrashAbort = false;

    getBgTaskRegistry().reconcileInterrupted(projectPath);

    const reconciled = getBgTaskRegistry().get(handle.taskId)!;
    expect(reconciled.status).toBe('interrupted');
    expect(reconciled.interruptedAt).toBeTypeOf('number');
    expect(reconciled.error).toContain('可从断点继续运行');

    // Readonly / discussion gate blocks bg_task_resume from silently resuming
    updateSessionPermissionMode(parent.id, 'discussion');
    const blockedRes = await bgTaskResumeTool.execute(
      { taskId: handle.taskId },
      {
        sessionId: parent.id,
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: runtime,
      },
    );
    expect(blockedRes.metadata).toMatchObject({
      ok: false,
      reason: 'permission-denied-readonly',
    });
    expect(getBgTaskRegistry().get(handle.taskId)?.status).toBe('interrupted');

    // Switch back to auto/execution mode -> Leader resume #1 (fails transiently so we can test circuit breaker)
    updateSessionPermissionMode(parent.id, 'auto');
    shouldFailChildRun = true;
    const resume1 = await runtime.resumeBgTask(handle.taskId, {
      projectPath,
      initiatedBy: 'leader',
    });
    expect(resume1.ok).toBe(true);
    if (resume1.ok) {
      expect(resume1.task.autoResumeCount).toBe(1);
      expect(resume1.task.resumedBy).toBe('leader');
      expect(resume1.handle.childSessionId).toBe(handle.childSessionId);
    }
    await vi.waitFor(() => {
      expect(getBgTaskRegistry().get(handle.taskId)?.status).toBe('failed');
    });

    // Leader resume #2 (also fails -> autoResumeCount reaches 2)
    const resume2 = await bgTaskResumeTool.execute(
      { taskId: handle.taskId },
      {
        sessionId: parent.id,
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: runtime,
      },
    );
    expect(resume2.metadata).toMatchObject({ ok: true });
    await vi.waitFor(() => {
      expect(getBgTaskRegistry().get(handle.taskId)?.status).toBe('failed');
    });
    expect(getBgTaskRegistry().get(handle.taskId)?.autoResumeCount).toBe(2);

    // Leader resume #3 MUST hit circuit breaker (autoResumeCount >= 2)!
    const resume3Leader = await runtime.resumeBgTask(handle.taskId, {
      projectPath,
      initiatedBy: 'leader',
    });
    expect(resume3Leader).toMatchObject({
      ok: false,
      code: 'auto-resume-limit',
      error: expect.stringContaining('上限'),
    });

    // Author manual click ('author') bypasses leader circuit breaker and completes!
    shouldFailChildRun = false;
    const resumeByAuthor = await runtime.resumeBgTask(handle.taskId, {
      projectPath,
      initiatedBy: 'author',
    });
    expect(resumeByAuthor.ok).toBe(true);
    await vi.waitFor(() => {
      expect(getBgTaskRegistry().get(handle.taskId)?.status).toBe('completed');
    });
    expect(getBgTaskRegistry().get(handle.taskId)?.result?.content).toContain(
      '北境驿道共设七处烽燧',
    );

    // Verify author-cancelled ('aborted') task is strictly rejected when initiatedBy === 'leader'
    blockNextChildRun = true;
    const handleToCancel = runtime.runSubagentBackground(parent.id, 'researcher', '查南境漕运', {
      notify: 'toast',
    });
    const cancelRes = getBgTaskRegistry().cancel(handleToCancel.taskId);
    expect(cancelRes.ok).toBe(true);
    blockNextChildRun = false;
    gateResolve?.();
    await vi.waitFor(() => {
      expect(getBgTaskRegistry().get(handleToCancel.taskId)?.status).toBe('aborted');
    });

    const leaderResumeAborted = await runtime.resumeBgTask(handleToCancel.taskId, {
      projectPath,
      initiatedBy: 'leader',
    });
    expect(leaderResumeAborted).toMatchObject({
      ok: false,
      code: 'aborted-by-author',
      error: expect.stringContaining('主动取消'),
    });
  });

  it('injects interrupted work awareness into Leader Session State snapshot on next turn (both discussion & auto modes)', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    const { updateSessionPermissionMode } = await import('../src/agent/session');

    let releaseBg!: () => void;
    let holdBg = true;
    let callCount = 0;
    const generate = vi.fn<GenerateFn>(async (): Promise<GenerateResult> => {
      callCount += 1;
      if (callCount === 1 && holdBg) {
        await new Promise<void>((resolve) => {
          releaseBg = resolve;
        });
        throw new DOMException('Simulated process crash', 'AbortError');
      }
      return {
        content: '收到，我看到后台有一项未完成考据任务，可为您恢复。',
        finishReason: 'stop',
      };
    });

    const runtime = createWorkflowRuntime({ generate });
    const leader = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'discussion',
    });
    const bgHandle = runtime.runSubagentBackground(leader.id, 'researcher', '梳理王城世家谱系', {
      notify: 'toast',
    });

    try {
      getBgTaskRegistry().__clearForTest();
      getBgTaskRegistry().reconcileInterrupted(projectPath);

      // 1) Default discussion/readonly mode instructs Leader NOT to silently resume
      await runtime.streamMessage({
        sessionId: leader.id,
        content: '我刚重启打开项目，现在进展到哪了？',
        abortSignal: new AbortController().signal,
        sendEvent: () => {},
      });

      const afterDiscussionTurn = runtime.getSession(leader.id)!;
      const discussionNote = afterDiscussionTurn.messages
        .filter((m) => m.kind === 'session_state_note')
        .at(-1)!.content;
      expect(discussionNote).toContain('异常中断可恢复工作');
      expect(discussionNote).toContain('当前处于讨论/只读模式：请勿静默拉起后台任务');
      expect(discussionNote).toContain(bgHandle.taskId);

      // 2) Auto/execution mode instructs Leader it can call bg_task_resume proactively
      updateSessionPermissionMode(leader.id, 'auto');
      await runtime.streamMessage({
        sessionId: leader.id,
        content: '请继续推进后台考据吧。',
        abortSignal: new AbortController().signal,
        sendEvent: () => {},
      });

      const afterAutoTurn = runtime.getSession(leader.id)!;
      const autoNote = afterAutoTurn.messages
        .filter((m) => m.kind === 'session_state_note')
        .at(-1)!.content;
      expect(autoNote).toContain('异常中断可恢复工作');
      expect(autoNote).toContain(bgHandle.taskId);
      expect(autoNote).toContain('bg_task_resume');
    } finally {
      holdBg = false;
      releaseBg?.();
    }
  });

  it('retains committed tool receipts when a sync SubagentRuntime.dispatch fails and injects <recovered_prior_tool_receipts> on retry', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { addMessage } = await import('../src/agent/session');

    const runtime = createWorkflowRuntime({
      generate: async () => ({ content: 'ok', finishReason: 'stop' }),
    });
    const parent = runtime.createSession({ agentName: 'writer', projectPath, mode: 'auto' });
    const receivedPrompts: string[] = [];

    // Attempt 1: executes tool, commits receipt to child session, then throws network timeout
    await expect(
      runtime.dispatchSubagent({
        parentSessionId: parent.id,
        role: 'research-agent',
        prompt: '核查禁军兵符流转线索',
        complete: async ({ session: child, prompt }) => {
          receivedPrompts.push(prompt);
          addMessage(child.id, {
            id: 'tool_msg_1',
            role: 'tool',
            content: '第4章：虎符上半枚藏于太庙暗格',
            toolResults: [
              {
                toolCallId: 'tc_1',
                toolName: 'query_story',
                output: '第4章：虎符上半枚藏于太庙暗格',
              },
            ],
            createdAt: Date.now(),
          });
          throw new Error('504 Gateway Timeout after 12 tool rounds');
        },
      }),
    ).rejects.toThrow('504 Gateway Timeout');

    // Attempt 2 (retry in same parent session & role): receives recovered tool receipt!
    const retryOut = await runtime.dispatchSubagent({
      parentSessionId: parent.id,
      role: 'research-agent',
      prompt: '核查禁军兵符流转线索',
      complete: async ({ prompt }) => {
        receivedPrompts.push(prompt);
        return { content: '综合已恢复线索：虎符在太庙暗格。' };
      },
    });
    expect(retryOut.result.content).toContain('太庙暗格');
    expect(receivedPrompts[1]).toContain('<recovered_prior_tool_receipts ');
    expect(receivedPrompts[1]).toContain('</recovered_prior_tool_receipts>');
    expect(receivedPrompts[1]).toContain('query_story');
    expect(receivedPrompts[1]).toContain('虎符上半枚藏于太庙暗格');

    // Attempt 3: cache cleared after success, no stale receipts injected
    await runtime.dispatchSubagent({
      parentSessionId: parent.id,
      role: 'research-agent',
      prompt: '全新调研任务',
      complete: async ({ prompt }) => {
        receivedPrompts.push(prompt);
        return { content: 'ok' };
      },
    });
    expect(receivedPrompts[2]).not.toContain('<recovered_prior_tool_receipts');
  });

  it('enforces readonly gate after session LRU eviction, normalizes cross-session project paths, dismisses interrupted bg tasks cleanly, and excludes aborted chains from leader prompt', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    const { evictSession, updateSessionPermissionMode } = await import('../src/agent/session');
    const { bgTaskResumeTool } = await import('../src/tool/bg-task-tools');
    const { RunStateStore } = await import('../src/runtime/runState');

    const releaseBgs: Array<() => void> = [];
    let holdBg = true;
    const generate = vi.fn<GenerateFn>(async (): Promise<GenerateResult> => {
      if (holdBg) {
        await new Promise<void>((resolve) => {
          releaseBgs.push(resolve);
        });
        throw new DOMException('Simulated crash', 'AbortError');
      }
      return { content: '后台完成', finishReason: 'stop' };
    });

    const runStateStore = new RunStateStore();
    const runtime = createWorkflowRuntime({ generate, runState: runStateStore });
    const parent = runtime.createSession({ agentName: 'writer', projectPath, mode: 'discussion' });
    const peerAuto = runtime.createSession({ agentName: 'writer', projectPath, mode: 'auto' });

    const bg1 = runtime.runSubagentBackground(parent.id, 'researcher', '核查城防图', {
      notify: 'toast',
    });
    const bg2 = runtime.runSubagentBackground(parent.id, 'researcher', '核查粮草册', {
      notify: 'toast',
    });

    await vi.waitFor(() => {
      expect(releaseBgs).toHaveLength(2);
    });
    getBgTaskRegistry().__clearForTest();
    holdBg = false;
    for (const release of releaseBgs) release();
    await vi.waitFor(() => {
      expect(runStateStore.getSnapshot(bg1.childSessionId)?.status).not.toBe('running');
      expect(runStateStore.getSnapshot(bg2.childSessionId)?.status).not.toBe('running');
    });
    getBgTaskRegistry().reconcileInterrupted(projectPath);

    // 1) Evict discussion session from LRU memory -> bg_task_resume MUST reload from disk and still block!
    evictSession(parent.id);
    const evictedBlocked = await bgTaskResumeTool.execute(
      { taskId: bg1.taskId },
      {
        sessionId: parent.id,
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: runtime,
      },
    );
    expect(evictedBlocked.metadata).toMatchObject({
      ok: false,
      reason: 'permission-denied-readonly',
    });

    // 2) Dismiss interrupted task bg2 -> transitions to aborted, refuses non-interrupted re-dismiss
    const dismissed = getBgTaskRegistry().dismissInterrupted(bg2.taskId);
    expect(dismissed.ok).toBe(true);
    expect(getBgTaskRegistry().get(bg2.taskId)?.status).toBe('aborted');
    expect(getBgTaskRegistry().dismissInterrupted(bg2.taskId).ok).toBe(false);

    // 3) Cross-session auto resume with slash/case variant projectPath succeeds on Windows
    updateSessionPermissionMode(peerAuto.id, 'auto');
    const variantPath =
      process.platform === 'win32' ? projectPath.replace(/\\/g, '/').toUpperCase() : projectPath;
    const crossSessionOk = await bgTaskResumeTool.execute(
      { taskId: bg1.taskId },
      {
        sessionId: peerAuto.id,
        projectPath: variantPath,
        abort: new AbortController().signal,
        skillExecutor: runtime,
      },
    );
    expect(crossSessionOk.metadata).toMatchObject({ ok: true });
    await vi.waitFor(() => {
      expect(getBgTaskRegistry().get(bg1.taskId)?.status).toBe('completed');
    });

    // 4) Resumable 'aborted' chapter chain IS retained in interrupted-task notice (marked status: aborted; leader warned not to auto-resume)
    runStateStore.setChainSnapshot(peerAuto.id, {
      runId: 'chain_aborted_7',
      status: 'aborted',
      currentNodeId: null,
      projectPath,
      completedNodes: ['brief-compiler-node'],
      pendingNodes: ['draft-writer-agent'],
      artifacts: { chapter_brief_input: { episodeId: 'ep_7' } },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      resumable: true,
      failedNodeId: 'draft-writer-agent',
    });
    await runtime.streamMessage({
      sessionId: peerAuto.id,
      content: '查看进度',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });
    const noteWithAborted =
      runtime
        .getSession(peerAuto.id)!
        .messages.filter((m) => m.kind === 'session_state_note')
        .at(-1)?.content ?? '';
    expect(noteWithAborted).toContain('chain_aborted_7');
    expect(noteWithAborted).toContain('status: aborted');
    expect(noteWithAborted).toContain('ep_7（已完成 1 步，停于 draft-writer-agent）');

    runStateStore.setChainSnapshot(peerAuto.id, {
      runId: 'chain_error_8',
      status: 'error',
      currentNodeId: null,
      projectPath,
      completedNodes: ['brief-compiler-node', 'context-loader-node'],
      pendingNodes: ['draft-writer-agent'],
      artifacts: { chapter_brief_input: { episodeId: 'ep_8' } },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      resumable: true,
      failedNodeId: 'draft-writer-agent',
    });
    await runtime.streamMessage({
      sessionId: peerAuto.id,
      content: '再次查看进度',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });
    const noteWithError = runtime
      .getSession(peerAuto.id)!
      .messages.filter((m) => m.kind === 'session_state_note')
      .at(-1)!.content;
    expect(noteWithError).toContain('chain_error_8');
    expect(noteWithError).toContain('ep_8（已完成 2 步，停于 draft-writer-agent）');
  });
});

describe('Phase 1 Resumability — WorkflowRuntime.runBackfill >20 chapters progressive skip & mid-batch recovery', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-backfill-resume-'));
    mockWorldWriteTool = undefined;
    mockMaterializeTool = undefined;
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    const { rmBestEffort } = await import('./rmBestEffort');
    rmBestEffort(projectPath);
    mockWorldWriteTool = undefined;
    mockMaterializeTool = undefined;
  });

  function writeNovelProject(chapterCount: number) {
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    const episodes: Array<{ id: string; index: number; title: string }> = [];
    const chapters: Array<{
      id: string;
      title: string;
      sort_order: number;
      sections: Array<{ id: string; sort_order: number; content_file: string }>;
    }> = [];

    for (let i = 0; i < chapterCount; i += 1) {
      const epId = `ep_${i + 1}`;
      const chId = `ch_${i + 1}`;
      const contentFile = `chapters/${chId}.md`;
      writeFileSync(
        path.join(projectPath, contentFile),
        `第${i + 1}章正文：林昭行至第${i + 1}座界碑。`,
        'utf8',
      );
      episodes.push({ id: epId, index: i, title: `第${i + 1}章` });
      chapters.push({
        id: chId,
        title: `第${i + 1}章`,
        sort_order: i,
        sections: [{ id: `${chId}_s1`, sort_order: 0, content_file: contentFile }],
      });
    }

    const doc = {
      meta: {
        id: 'p_novel',
        name: 'backfill-25',
        type: 'novel',
        version: 1,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      episode_outlines: episodes,
      novel: { chapters },
    };
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8');
  }

  function makeValidAxisGenerate(failOnEpisodeMarker?: string) {
    return vi.fn<GenerateFn>(async (messages) => {
      const prompt = messages.map((m) => m.content).join('\n');
      if (failOnEpisodeMarker && prompt.includes(failOnEpisodeMarker)) {
        throw new Error(`network reset at ${failOnEpisodeMarker}`);
      }
      return {
        content: JSON.stringify({
          storyTime: 1,
          title: 'axis-ok',
          subjects: [{ id: 'lin', type: 'character', name: '林昭', sourceCardId: 'char_lin' }],
          patches: [
            {
              subjectId: 'lin',
              path: '/stamina',
              op: 'increment',
              value: -1,
              summary: '赶路消耗',
              axis: 'physical',
            },
          ],
        }),
        toolCalls: [],
        usage: null,
      };
    });
  }

  it('progressively advances across 25 chapters (batch 1: 1..20 -> batch 2: 21..25 -> batch 3: 0) instead of looping on 1..20', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    writeNovelProject(25);

    const writtenEpisodeIds: string[] = [];
    mockWorldWriteTool = {
      execute: vi.fn(async (req: { slice: { episodeId: string } }) => {
        writtenEpisodeIds.push(req.slice.episodeId);
      }),
    };

    const generate = makeValidAxisGenerate();
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'creative-director', projectPath });

    // Batch 1 processes ep_1..ep_20 (capped at 20, degraded: true indicating remaining chapters)
    const run1 = await runtime.runBackfill(session.id);
    expect(run1.ok).toBe(true);
    expect(run1.episodesProcessed).toBe(20);
    expect(run1.degraded).toBe(true);
    expect(writtenEpisodeIds).toHaveLength(20);
    expect(writtenEpisodeIds[0]).toBe('ep_1');
    expect(writtenEpisodeIds[19]).toBe('ep_20');

    // Batch 2 automatically skips ep_1..ep_20 and processes ep_21..ep_25!
    const run2 = await runtime.runBackfill(session.id);
    expect(run2.ok).toBe(true);
    expect(run2.episodesProcessed).toBe(5);
    expect(run2.degraded).toBeUndefined();
    expect(writtenEpisodeIds.slice(20)).toEqual(['ep_21', 'ep_22', 'ep_23', 'ep_24', 'ep_25']);

    // Batch 3 sees all 25 chapters up-to-date and makes 0 LLM calls
    const callsBeforeRun3 = generate.mock.calls.length;
    const run3 = await runtime.runBackfill(session.id);
    expect(run3.ok).toBe(true);
    expect(run3.episodesProcessed).toBe(0);
    expect(generate.mock.calls.length).toBe(callsBeforeRun3);
  });

  it('resumes directly from chapter 15 after a mid-batch network drop on chapter 15 without re-burning chapters 1..14', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    writeNovelProject(18);

    const writtenEpisodesAttempt1: string[] = [];
    mockWorldWriteTool = {
      execute: vi.fn(async (req: { slice: { episodeId: string } }) => {
        if (req.slice.episodeId === 'ep_15') {
          throw new Error('sqlite busy at ep_15');
        }
        writtenEpisodesAttempt1.push(req.slice.episodeId);
      }),
    };

    // Fail axis extraction on chapter 15 prose ('第15章正文') so allAxesSucceeded is false for ep_15
    const generateAttempt1 = makeValidAxisGenerate('第15章正文');
    const runtime1 = createWorkflowRuntime({ generate: generateAttempt1 });
    const session1 = runtime1.createSession({ agentName: 'creative-director', projectPath });

    await runtime1.runBackfill(session1.id);

    // Check incremental progress file: ep_1..ep_14 + ep_16..ep_18 succeeded, while ep_15 is NOT marked completed!
    const progressPath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'world-backfill-progress.json',
    );
    expect(existsSync(progressPath)).toBe(true);
    const progress = JSON.parse(readFileSync(progressPath, 'utf8')) as {
      episodes: Record<string, { draftSha256: string }>;
    };
    expect(Object.keys(progress.episodes)).toContain('ep_1');
    expect(Object.keys(progress.episodes)).toContain('ep_14');
    expect(Object.keys(progress.episodes)).not.toContain('ep_15');

    // Attempt 2: network restored -> skips ep_1..ep_14 (and ep_16..ep_18), runs ONLY ep_15!
    const writtenEpisodesAttempt2: string[] = [];
    mockWorldWriteTool = {
      execute: vi.fn(async (req: { slice: { episodeId: string } }) => {
        writtenEpisodesAttempt2.push(req.slice.episodeId);
      }),
    };
    const generateAttempt2 = makeValidAxisGenerate();
    const runtime2 = createWorkflowRuntime({ generate: generateAttempt2 });
    const session2 = runtime2.createSession({ agentName: 'creative-director', projectPath });

    const resumed = await runtime2.runBackfill(session2.id);
    expect(resumed.ok).toBe(true);
    expect(resumed.episodesProcessed).toBe(1);
    expect(writtenEpisodesAttempt2).toEqual(['ep_15']);
    expect(generateAttempt2).toHaveBeenCalledTimes(5); // 1 episode * 5 axes!
  });

  it('wires planWorldBackfill and publishWorldGeneration ports when provided', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    writeNovelProject(5);

    const writtenEpisodeIds: string[] = [];
    mockWorldWriteTool = {
      execute: vi.fn(async (req: { slice: { episodeId: string } }) => {
        writtenEpisodeIds.push(req.slice.episodeId);
      }),
    };

    const planWorldBackfill = vi.fn(async () => ({
      gaps: [
        { episodeId: 'ep_3', reason: 'missing' as const },
        { episodeId: 'ep_5', reason: 'draft_changed' as const },
      ],
      scannedEpisodes: 5,
      completeCount: 3,
    }));
    const publishedEpisodeIds: string[] = [];
    const publishWorldGeneration = vi.fn(async (req: { generation: { episodeId: string } }) => {
      publishedEpisodeIds.push(req.generation.episodeId);
      return {
        published: true,
        generation: 1,
        generationStatus: 'succeeded' as const,
      };
    });

    const generate = makeValidAxisGenerate();
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'creative-director', projectPath });

    const res = await runtime.runBackfill(session.id, {
      planWorldBackfill,
      publishWorldGeneration,
    });

    expect(res.ok).toBe(true);
    expect(res.episodesProcessed).toBe(2);
    expect(publishedEpisodeIds).toEqual(['ep_3', 'ep_5']);
    expect(planWorldBackfill).toHaveBeenCalledTimes(1);
    expect(publishWorldGeneration).toHaveBeenCalledTimes(2);
  });
});
