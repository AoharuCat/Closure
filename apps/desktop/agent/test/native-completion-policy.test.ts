import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { closeDb } from '../src/agent/persistence';
import { registry } from '../src/tool/registry';
import { presentResultTool } from '../src/tool/present-result';
import type { PiNativeTurnInput } from '@closure/shared-contracts';
import type { GenerateFn } from '../src/nodes/llm-node';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

let projectPath: string;
beforeEach(() => {
  projectPath = mkdtempSync(path.join(os.tmpdir(), 'native-completion-policy-'));
  registry.__clearForTest();
  registry.register(presentResultTool);
});
afterEach(() => {
  closeDb(projectPath);
  rmBestEffort(projectPath);
});

const present = {
  content: '规范收尾',
  finishReason: 'tool_calls' as const,
  toolCalls: [
    {
      id: 'present-1',
      name: 'present_result',
      arguments: JSON.stringify({ awaiting_intent_confirmation: true, summary: '等作者确认' }),
    },
  ],
};

describe('native plan/discuss completion policy', () => {
  it.each(['plan', 'discuss'] as const)(
    '%s repairs once in the exact original domain, without subtracting an internal allowance',
    async (mode) => {
      const generate = vi
        .fn<GenerateFn>()
        .mockResolvedValueOnce({ content: '未声明收尾', finishReason: 'stop' })
        .mockResolvedValueOnce(present);
      const ports = scriptedNativePorts(generate);
      const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      runtime.setSessionBehaviorMode(session.id, mode);
      const events: unknown[] = [];
      await runtime.streamMessage({
        sessionId: session.id,
        content: '检查改动影响',
        abortSignal: new AbortController().signal,
        runPlan: { planId: 'original-plan' },
        sendEvent: (event) => events.push(event),
      });
      const calls = vi.mocked(ports.runNativeTurn).mock.calls;
      expect(calls).toHaveLength(2);
      const original = calls[0][0];
      const repair = calls[1][0];
      expect(original.maxRounds).toBe(50);
      expect(repair).toMatchObject({
        sessionId: original.sessionId,
        projectPath: original.projectPath,
        followUpOfRequestId: original.requestId,
        maxRounds: 50,
        permissionMode: original.permissionMode,
      });
      expect(repair.requestId).toBe(`${original.requestId}:present-result`);
      expect(repair).not.toHaveProperty('runPlan');
      expect(repair.abort).toBe(original.abort);
      expect(repair.sourceRevisions).toEqual(original.sourceRevisions);
      expect(runtime.getRunState(session.id)?.status).toBe('completed');
      expect(events.some((event) => JSON.stringify(event).includes('未声明收尾'))).toBe(false);
    },
  );

  it('an actual present_result outcome completes without another native submission', async () => {
    const generate = vi.fn<GenerateFn>().mockResolvedValueOnce(present);
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    runtime.setSessionBehaviorMode(session.id, 'plan');
    await runtime.sendMessage({
      sessionId: session.id,
      content: '检查改动影响',
      abortSignal: new AbortController().signal,
    });
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(1);
    expect(runtime.getRunState(session.id)?.status).toBe('completed');
  });

  it('normal mode accepts a natural native end without completion repair', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({ content: '自然收尾', finishReason: 'stop' }));
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({
      sessionId: session.id,
      content: '检查改动影响',
      abortSignal: new AbortController().signal,
    });
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(1);
  });

  it('a repair with no present_result refuses rather than publishing success', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({ content: '仍未声明', finishReason: 'stop' }));
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    runtime.setSessionBehaviorMode(session.id, 'plan');
    await expect(
      runtime.sendMessage({
        sessionId: session.id,
        content: '检查改动影响',
        abortSignal: new AbortController().signal,
      }),
    ).rejects.toThrow('native-dialogue:present-result-required');
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(2);
    expect(runtime.getRunState(session.id)?.status).toBe('error');
  });

  it('cancellation after the first result prevents completion repair', async () => {
    const controller = new AbortController();
    const generate = vi.fn<GenerateFn>(async () => {
      controller.abort();
      return { content: '中止前原文', finishReason: 'stop' };
    });
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    runtime.setSessionBehaviorMode(session.id, 'discuss');
    await expect(
      runtime.sendMessage({
        sessionId: session.id,
        content: '检查改动影响',
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(1);
  });

  it.each(['plan', 'normal'] as const)(
    '%s completion repair survives crossing the historical round estimate',
    async (mode) => {
      const generate = vi.fn<GenerateFn>().mockResolvedValueOnce(present);
      const ports = scriptedNativePorts(generate);
      vi.mocked(ports.runNativeTurn).mockImplementationOnce(async (input: PiNativeTurnInput) => {
        for (let round = 0; round < 51; round += 1)
          input.onEvent?.({
            kind: 'assistant',
            messageId: `a-${round}`,
            nativeEntryId: `a-${round}`,
            text: '下一刀：',
            toolCalls: [],
          });
        return { status: 'completed', answerEntryId: 'a-50' };
      });
      const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      runtime.setSessionBehaviorMode(session.id, mode);
      await runtime.sendMessage({
        sessionId: session.id,
        content: '检查改动影响',
        abortSignal: new AbortController().signal,
      });
      const calls = vi.mocked(ports.runNativeTurn).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1][0].maxRounds).toBe(50);
      expect(calls[1][0].followUpOfRequestId).toBe(calls[0][0].requestId);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(runtime.getRunState(session.id)?.status).toBe('completed');
    },
  );

  it('historical host budget failure remains an error without replaying its request', async () => {
    const generate = vi.fn<GenerateFn>();
    const ports = scriptedNativePorts(generate);
    vi.mocked(ports.runNativeTurn).mockResolvedValueOnce({
      status: 'error',
      error: 'turn-round-budget-exceeded:maxRounds=50',
    });
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    runtime.setSessionBehaviorMode(session.id, 'discuss');
    await expect(
      runtime.sendMessage({
        sessionId: session.id,
        content: '检查改动影响',
        abortSignal: new AbortController().signal,
      }),
    ).rejects.toThrow('turn-round-budget-exceeded:maxRounds=50');
    expect(runtime.getRunState(session.id)?.status).toBe('error');
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
  });

  it('rejects present_result when assistant message has no visible text (thinking-only) and continues to emit visible reply', async () => {
    const emptyTextPresent = {
      content: '',
      reasoning: '把全部回答写在了思考过程里',
      finishReason: 'tool_calls' as const,
      toolCalls: [
        {
          id: 'present-empty',
          name: 'present_result',
          arguments: JSON.stringify({
            awaiting_intent_confirmation: true,
            summary: '空白正文收尾',
          }),
        },
      ],
    };
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(emptyTextPresent)
      .mockResolvedValueOnce(present);
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    runtime.setSessionBehaviorMode(session.id, 'discuss');
    const events: unknown[] = [];
    await runtime.streamMessage({
      sessionId: session.id,
      content: '我应该做什么？',
      abortSignal: new AbortController().signal,
      sendEvent: (e) => events.push(e),
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(1);
    const assistants = runtime
      .getSession(session.id)!
      .messages.filter((m) => m.role === 'assistant');
    expect(assistants.at(-1)?.content).toBe('规范收尾');
  });

  it('retrying a turn that failed after ask_author answer continues from the answered question without duplicating the initial user prompt', async () => {
    const generate = vi.fn<GenerateFn>().mockResolvedValueOnce(present);
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    session.messages.push(
      { id: 'u-init', role: 'user', content: '穿越到一个魔法少女世界', createdAt: 1 },
      {
        id: 'a-ask',
        nativeEntryId: '242',
        role: 'assistant',
        content: '请确认方向',
        toolCalls: [{ id: 'ask-1', name: 'ask_author', arguments: '{"question":"方向？"}' }],
        createdAt: 2,
      },
      {
        id: 't-ask',
        nativeEntryId: '245',
        role: 'tool',
        content: '作者自己写道：先参考翁法罗斯永劫轮回',
        toolResults: [
          {
            toolCallId: 'ask-1',
            toolName: 'ask_author',
            output: '作者自己写道：先参考翁法罗斯永劫轮回',
          },
        ],
        createdAt: 3,
      },
    );
    session.status = 'error';
    await runtime.streamMessage({
      sessionId: session.id,
      content: '穿越到一个魔法少女世界',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });
    const userMsgs = runtime
      .getSession(session.id)!
      .messages.filter((m) => m.role === 'user' && m.kind !== 'session_state_note');
    expect(userMsgs).toHaveLength(1);
    expect(userMsgs[0]!.id).toBe('u-init');
    const turnCall = vi.mocked(ports.runNativeTurn).mock.calls[0]![0];
    expect(String(turnCall.userContent)).toContain('Continue from where you left off.');
    expect(String(turnCall.userContent)).toContain('作者自己写道：先参考翁法罗斯永劫轮回');
  });

  it('auto-continues in normal/creation mode when assistant stops with a dangling tool lead-in without present_result', async () => {
    const danglingLeadIn = {
      content:
        '下一刀：这部书分几卷。每卷拆一颗螺丝是这份草案最强的结构资产，但六颗螺丝排成六卷，中段的书很难撑住。',
      reasoning: '我给三个候选：全 6 卷、压缩 3 卷、合并成 4 卷。好，问这个。',
      finishReason: 'stop' as const,
    };
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(danglingLeadIn)
      .mockResolvedValueOnce(present);
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    runtime.setSessionCreationMode(session.id, true);
    await runtime.streamMessage({
      sessionId: session.id,
      content: '接续上一轮对话的草案，开创作模式讨论',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(2);
    const repairCall = vi.mocked(ports.runNativeTurn).mock.calls[1]![0];
    expect(repairCall.requestId).toContain(':auto-continue:1');
    expect(String(repairCall.userContent)).toContain('你在上一条消息中尚未完成本回合动作');
    const assistants = runtime
      .getSession(session.id)!
      .messages.filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(2);
    expect(assistants[0]!.content).toContain('下一刀：这部书分几卷');
    expect(assistants[1]!.content).toBe('规范收尾');
  });
});

describe('native-only entry refusal', () => {
  it.each(['send', 'stream'] as const)(
    '%s refuses missing ports before optional model judgment',
    async (lane) => {
      const generate = vi.fn<GenerateFn>();
      const runtime = createWorkflowRuntime({ generate });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      const input = {
        sessionId: session.id,
        content: '需要方法论判断的创作需求',
        abortSignal: new AbortController().signal,
      };
      const call =
        lane === 'send'
          ? runtime.sendMessage(input)
          : runtime.streamMessage({
              ...input,
              abortSignal: new AbortController().signal,
              sendEvent: vi.fn(),
            });
      await expect(call).rejects.toThrow('native-agent-loop:ports-unavailable');
      expect(generate).not.toHaveBeenCalled();
    },
  );

  it.each(['project-unavailable', 'model-unsupported'] as const)(
    '%s never selects another text engine',
    async (reason) => {
      const generate = vi.fn<GenerateFn>();
      const ports = scriptedNativePorts(generate);
      if (reason === 'project-unavailable')
        vi.mocked(ports.isProjectNativeActive).mockResolvedValue(false);
      else vi.mocked(ports.supportsNativeModel).mockResolvedValue(false);
      const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      await expect(
        runtime.sendMessage({
          sessionId: session.id,
          content: '创作需求',
          abortSignal: new AbortController().signal,
        }),
      ).rejects.toThrow(`native-agent-loop:${reason}`);
      expect(ports.runNativeTurn).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
    },
  );
});
