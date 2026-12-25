import type { IpcMainInvokeEvent } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKBENCH_CHANNELS } from '@closure/shared-contracts/contracts/channels';

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>>(),
  authorize: vi.fn(),
  read: vi.fn(),
  answer: vi.fn(),
  setMode: vi.fn(),
  message: vi.fn(),
  cancelMessage: vi.fn(),
  taskView: vi.fn(),
  childRoundTarget: vi.fn(),
  childRoundAction: vi.fn(),
  runtime: vi.fn(),
  refresh: vi.fn(),
  resolveQuestion: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>,
    ) => {
      fixture.handlers.set(channel, handler);
    },
  },
}));
vi.mock('../main/core/nativeProjectAuthority', () => ({
  authorizedNativeProject: fixture.authorize,
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: {
    readNativeWorkbench: fixture.read,
    answerNativeWorkbenchExecution: fixture.answer,
    setNativeWorkbenchMode: fixture.setMode,
    sendNativeWorkbenchMessage: fixture.message,
    cancelNativeWorkbenchMessage: fixture.cancelMessage,
    readNativeWorkbenchTaskView: fixture.taskView,
    readNativeWorkbenchChildRoundTarget: fixture.childRoundTarget,
    readNativeWorkbenchChildRoundAction: fixture.childRoundAction,
  },
}));
import { registerWorkbenchIpc } from '../main/ipc/workbenchIpc';
import { assertWorkbenchExecutionSuccessor } from '../main/runtime/piDurable/workbenchExecutionSuccessor';

function event(isMainFrame = true): IpcMainInvokeEvent {
  const mainFrame = {};
  return {
    senderFrame: isMainFrame ? mainFrame : {},
    sender: { id: 17, mainFrame, isDestroyed: () => false },
  } as unknown as IpcMainInvokeEvent;
}
function invoke(channel: string, input: unknown, sender = event()): Promise<unknown> {
  const handler = fixture.handlers.get(channel);
  if (!handler) throw new Error(`Missing registered handler ${channel}`);
  return handler(sender, input);
}
const session = { projectPath: 'fixture-project', sessionId: 'session-1' };
const authority = {
  version: 1,
  workId: 'work-1',
  sessionId: session.sessionId,
  state: 'discussion',
  revision: 9,
};
const scope = {
  taskId: 'write-1',
  goal: 'Revise chapter 1',
  targets: [{ domain: 'chapter', id: 'chapter-1' }],
  toolIds: ['rewrite_passage'],
  termination: { kind: 'task', taskId: 'write-1' },
};
const answer = {
  ...session,
  id: 'answer-1',
  questionId: 'question-1',
  text: '开始，只修改第一章',
  allow: true,
  expectedRevision: 3,
};
const message = {
  id: 'message-7',
  text: 'Use the revised ending',
  target: {
    operation: {
      projectPath: session.projectPath,
      sessionId: 'child-2',
      originalRequestId: 'request-3',
    },
    parentSessionId: session.sessionId,
    conversationId: '11',
    taskId: '12',
    attemptId: 'attempt-4',
    inputRevision: 2,
  },
};

describe('workbench IPC qualification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.handlers.clear();
    fixture.authorize.mockReturnValue('canonical-trusted-project');
    fixture.refresh.mockResolvedValue(authority);
    fixture.resolveQuestion.mockReturnValue({ kind: 'write', text: answer.text });
    fixture.runtime.mockReturnValue({
      refreshWorkbenchAuthority: fixture.refresh,
      resolveQuestion: fixture.resolveQuestion,
    });
    registerWorkbenchIpc({ runtime: fixture.runtime });
  });

  it('registers exactly the fixed public channels without constructing a host', () => {
    expect([...fixture.handlers.keys()].sort()).toEqual(Object.values(WORKBENCH_CHANNELS).sort());
    expect(fixture.handlers.size).toBe(20);
    expect(fixture.read).not.toHaveBeenCalled();
    expect(fixture.authorize).not.toHaveBeenCalled();
    expect(fixture.runtime).not.toHaveBeenCalled();
    expect(fixture.childRoundTarget).not.toHaveBeenCalled();
    expect(fixture.childRoundAction).not.toHaveBeenCalled();
  });

  const roundReads = [
    {
      channel: WORKBENCH_CHANNELS.readChildRoundTarget,
      port: fixture.childRoundTarget,
      input: {
        projectPath: session.projectPath,
        parentSessionId: session.sessionId,
        sessionId: 'child-2',
        operation: message.target.operation,
      },
      result: {
        projectPath: session.projectPath,
        leaderSessionId: session.sessionId,
        sessionId: 'child-2',
        conversationId: '11',
        requestId: 'request-3',
        answerEntryId: '21',
        answerSha256: 'a'.repeat(64),
        bindingSha256: 'b'.repeat(64),
      },
    },
    {
      channel: WORKBENCH_CHANNELS.readChildRoundAction,
      port: fixture.childRoundAction,
      input: {
        projectPath: session.projectPath,
        sessionId: session.sessionId,
        actionId: 'action-1',
      },
      result: { actionId: 'action-1', requestId: 'request-3', state: 'completed', children: [] },
    },
  ] as const;

  for (const { channel, port, input, result } of roundReads) {
    it(`${channel}: qualifies exact readonly input lazily and preserves the native result`, async () => {
      port.mockResolvedValueOnce(result);
      const sender = event();
      await expect(invoke(channel, input, sender)).resolves.toBe(result);
      expect(fixture.authorize).toHaveBeenCalledExactlyOnceWith(sender, session.projectPath);
      expect(port).toHaveBeenCalledExactlyOnceWith(input);
      expect(fixture.authorize.mock.invocationCallOrder[0]).toBeLessThan(
        port.mock.invocationCallOrder[0]!,
      );
      expect(fixture.runtime).not.toHaveBeenCalled();
      expect(fixture.refresh).not.toHaveBeenCalled();
      expect(fixture.resolveQuestion).not.toHaveBeenCalled();
      expect(fixture.answer).not.toHaveBeenCalled();
      expect(fixture.message).not.toHaveBeenCalled();
    });

    it.each(['child', 'missing'] as const)(
      `${channel}: refuses %s frame before authority or native lookup`,
      async (frame) => {
        const sender = event(false);
        if (frame === 'missing') Object.assign(sender, { senderFrame: undefined });
        await expect(invoke(channel, input, sender)).rejects.toThrow('workbench:untrusted-frame');
        expect(fixture.authorize).not.toHaveBeenCalled();
        expect(port).not.toHaveBeenCalled();
        expect(fixture.runtime).not.toHaveBeenCalled();
      },
    );

    it.each(['missing-field', 'unknown-authority'] as const)(
      `${channel}: strict %s schema fails before authority or native lookup`,
      async (kind) => {
        const raw =
          kind === 'missing-field'
            ? { projectPath: session.projectPath }
            : { ...input, grant: true };
        await expect(invoke(channel, raw)).rejects.toThrow();
        expect(fixture.authorize).not.toHaveBeenCalled();
        expect(port).not.toHaveBeenCalled();
        expect(fixture.runtime).not.toHaveBeenCalled();
      },
    );

    it.each(['unassociated', 'project-mismatch'] as const)(
      `${channel}: honors %s authority refusal before native lookup`,
      async (reason) => {
        fixture.authorize.mockImplementationOnce(() => {
          throw new Error(`native-project-${reason}`);
        });
        await expect(invoke(channel, input)).rejects.toThrow(`native-project-${reason}`);
        expect(port).not.toHaveBeenCalled();
        expect(fixture.runtime).not.toHaveBeenCalled();
      },
    );

    it(`${channel}: preserves unavailable/null and host failure without synthesizing a round`, async () => {
      port.mockResolvedValueOnce(null);
      await expect(invoke(channel, input)).resolves.toBeNull();
      const failure = new Error('native-round-stale-binding');
      port.mockRejectedValueOnce(failure);
      await expect(invoke(channel, input)).rejects.toBe(failure);
      expect(port).toHaveBeenCalledTimes(2);
      expect(fixture.runtime).not.toHaveBeenCalled();
      expect(fixture.message).not.toHaveBeenCalled();
    });
  }

  it('qualifies the selected ancestor read as read-only without rewriting exact operation or expected target', async () => {
    const input = {
      projectPath: session.projectPath,
      parentSessionId: session.sessionId,
      sessionId: 'child-2',
      operation: message.target.operation,
      expectedTarget: message.target,
    };
    const result = { status: 'unavailable', reason: 'actual-record-unavailable' };
    fixture.taskView.mockResolvedValueOnce(result);
    await expect(invoke(WORKBENCH_CHANNELS.readTaskView, input)).resolves.toBe(result);
    expect(fixture.authorize).toHaveBeenCalledWith(expect.anything(), session.projectPath);
    expect(fixture.taskView).toHaveBeenCalledExactlyOnceWith(input);
    await expect(
      invoke(WORKBENCH_CHANNELS.readTaskView, { ...input, grant: true }),
    ).rejects.toThrow();
    await expect(invoke(WORKBENCH_CHANNELS.readTaskView, input, event(false))).rejects.toThrow(
      'workbench:untrusted-frame',
    );
    expect(fixture.taskView).toHaveBeenCalledOnce();
  });

  it('rejects an iframe before parsing or invoking any project or host capability', async () => {
    await expect(invoke(WORKBENCH_CHANNELS.read, session, event(false))).rejects.toThrow(
      'workbench:untrusted-frame',
    );
    expect(fixture.authorize).not.toHaveBeenCalled();
    expect(fixture.read).not.toHaveBeenCalled();
  });

  it('rejects malformed or extra authority fields before invoking the host', async () => {
    await expect(
      invoke(WORKBENCH_CHANNELS.read, { ...session, grant: { state: 'execution' } }),
    ).rejects.toThrow();
    await expect(invoke(WORKBENCH_CHANNELS.read, { ...session, sessionId: '' })).rejects.toThrow();
    expect(fixture.authorize).not.toHaveBeenCalled();
    expect(fixture.read).not.toHaveBeenCalled();
  });

  it('fails a project outside the sender association before the native call', async () => {
    fixture.authorize.mockImplementationOnce(() => {
      throw new Error('native-project-authority-mismatch');
    });
    await expect(invoke(WORKBENCH_CHANNELS.read, session)).rejects.toThrow(
      'native-project-authority-mismatch',
    );
    expect(fixture.read).not.toHaveBeenCalled();
  });

  it('returns the actual host state and propagates authority failures without synthesizing success', async () => {
    fixture.read.mockResolvedValueOnce(authority);
    await expect(invoke(WORKBENCH_CHANNELS.read, session)).resolves.toBe(authority);
    expect(fixture.authorize).toHaveBeenCalledWith(expect.anything(), session.projectPath);
    expect(fixture.read).toHaveBeenCalledWith(session);
    fixture.read.mockRejectedValueOnce(new Error('host-session-not-found'));
    await expect(invoke(WORKBENCH_CHANNELS.read, session)).rejects.toThrow(
      'host-session-not-found',
    );
  });

  it('reports an unavailable capability without falling back to another execution route', async () => {
    await expect(
      invoke(WORKBENCH_CHANNELS.revokeExecution, { ...session, expectedRevision: 1 }),
    ).rejects.toThrow('workbench:host-unavailable');
    expect(fixture.read).not.toHaveBeenCalled();
  });

  it('preserves the exact child operation, parent, attempt and revision after project qualification', async () => {
    const receipt = { id: message.id, state: 'queued', target: message.target };
    fixture.message.mockResolvedValueOnce(receipt);
    await expect(invoke(WORKBENCH_CHANNELS.message, message)).resolves.toBe(receipt);
    expect(fixture.authorize).toHaveBeenCalledWith(expect.anything(), session.projectPath);
    expect(fixture.message).toHaveBeenCalledWith(message);
    expect(fixture.message.mock.calls[0][0].target.operation.projectPath).toBe(session.projectPath);
    await expect(
      invoke(WORKBENCH_CHANNELS.message, {
        ...message,
        target: { ...message.target, inputRevision: 0 },
      }),
    ).rejects.toThrow();
    expect(fixture.message).toHaveBeenCalledOnce();
  });

  it('requires an explicit scope for allowance and passes the real answer to the host', async () => {
    await expect(invoke(WORKBENCH_CHANNELS.answerExecution, answer)).rejects.toThrow();
    expect(fixture.answer).not.toHaveBeenCalled();
    fixture.answer.mockRejectedValueOnce(new Error('workbench-revision-conflict'));
    await expect(invoke(WORKBENCH_CHANNELS.answerExecution, { ...answer, scope })).rejects.toThrow(
      'workbench-revision-conflict',
    );
    expect(fixture.answer).toHaveBeenCalledWith({ ...answer, scope });
    expect(fixture.refresh).not.toHaveBeenCalled();
    expect(fixture.resolveQuestion).not.toHaveBeenCalled();
  });

  it('records the author answer, projects actual host state, then resumes exactly the reserved waiter', async () => {
    const order: string[] = [];
    fixture.answer.mockImplementationOnce(async () => {
      order.push('answer');
      return authority;
    });
    fixture.refresh.mockImplementationOnce(async () => {
      order.push('project');
      return authority;
    });
    fixture.resolveQuestion.mockImplementationOnce(() => {
      order.push('resume');
      return { kind: 'write', text: answer.text };
    });
    await expect(invoke(WORKBENCH_CHANNELS.answerExecution, { ...answer, scope })).resolves.toBe(
      authority,
    );
    expect(order).toEqual(['answer', 'project', 'resume']);
    expect(fixture.resolveQuestion).toHaveBeenCalledWith(
      session.sessionId,
      'workbench-execution:question-1',
      { kind: 'write', text: answer.text },
      session.projectPath,
    );
  });

  it('does not resume if the actual authority cannot be refreshed', async () => {
    fixture.answer.mockResolvedValueOnce(authority);
    fixture.refresh.mockRejectedValueOnce(new Error('workbench-authority-projection-unavailable'));
    await expect(invoke(WORKBENCH_CHANNELS.answerExecution, { ...answer, scope })).rejects.toThrow(
      'workbench-authority-projection-unavailable',
    );
    expect(fixture.resolveQuestion).not.toHaveBeenCalled();
  });

  it('reports a missing live continuation even when the author answer was durably saved', async () => {
    fixture.answer.mockResolvedValueOnce(authority);
    fixture.resolveQuestion.mockReturnValueOnce({
      kind: 'write',
      text: answer.text,
      fallback: true,
    });
    await expect(invoke(WORKBENCH_CHANNELS.answerExecution, { ...answer, scope })).rejects.toThrow(
      'workbench:answer-continuation-recovery',
    );
    expect(fixture.resolveQuestion).toHaveBeenCalledOnce();
  });

  it('switches mode directly via guarded workbench:set-mode and refreshes runtime projection', async () => {
    const execAuthority = { ...authority, state: 'execution' as const, revision: 10 };
    fixture.setMode.mockResolvedValueOnce(execAuthority);
    fixture.refresh.mockResolvedValueOnce(execAuthority);
    await expect(
      invoke(WORKBENCH_CHANNELS.setMode, { ...session, state: 'execution' }),
    ).resolves.toEqual(execAuthority);
    expect(fixture.authorize).toHaveBeenCalledWith(expect.anything(), session.projectPath);
    expect(fixture.setMode).toHaveBeenCalledWith({ ...session, state: 'execution' });
    expect(fixture.refresh).toHaveBeenCalledWith(session.sessionId);

    // Rejects untrusted child frame & invalid state before touching host
    await expect(
      invoke(WORKBENCH_CHANNELS.setMode, { ...session, state: 'execution' }, event(false)),
    ).rejects.toThrow('workbench:untrusted-frame');
    await expect(
      invoke(WORKBENCH_CHANNELS.setMode, { ...session, state: 'auto' }),
    ).rejects.toThrow();
    expect(fixture.setMode).toHaveBeenCalledOnce();

    // P2-4: Rejects escalating a historical readonly session before touching host
    fixture.runtime.mockReturnValueOnce({
      refreshWorkbenchAuthority: fixture.refresh,
      resolveQuestion: fixture.resolveQuestion,
      getSession: () => ({
        id: session.sessionId,
        permissionMode: 'discussion',
        capabilityMode: 'readonly',
      }),
    });
    await expect(
      invoke(WORKBENCH_CHANNELS.setMode, { ...session, state: 'execution' }),
    ).rejects.toThrow('workbench-readonly-session-cannot-escalate');
    expect(fixture.setMode).toHaveBeenCalledOnce();
  });

  it('supports persistSessionExecution: records answer first, escalates to session-manual mode, refreshes, then resumes', async () => {
    const order: string[] = [];
    const manualAuthority = {
      ...authority,
      state: 'execution' as const,
      revision: 5,
      grant: {
        questionId: 'manual-mode:sw-1',
        questionEntryId: '12',
        answerEntryId: '12',
        answerText: '人类切换至持久执行模式',
        scope: {
          taskId: 'session-manual',
          goal: '会话级持久执行授权',
          targets: [{ domain: 'file' as const, id: '*' }],
          toolIds: ['*'],
          termination: { kind: 'manual' as const, condition: '会话级持久执行' },
        },
        grantedAtMs: 200,
      },
    };
    fixture.answer.mockImplementationOnce(async () => {
      order.push('answer');
      return { ...authority, state: 'execution' as const, revision: 4 };
    });
    fixture.setMode.mockImplementationOnce(async () => {
      order.push('setMode');
      return manualAuthority;
    });
    fixture.refresh.mockImplementationOnce(async () => {
      order.push('project');
      return manualAuthority;
    });
    fixture.resolveQuestion.mockImplementationOnce(() => {
      order.push('resume');
      return { kind: 'write', text: answer.text };
    });

    const payload = { ...answer, scope, persistSessionExecution: true };
    await expect(invoke(WORKBENCH_CHANNELS.answerExecution, payload)).resolves.toEqual(
      manualAuthority,
    );
    expect(order).toEqual(['answer', 'setMode', 'project', 'resume']);
    expect(fixture.answer).toHaveBeenCalledExactlyOnceWith(payload);
    expect(fixture.setMode).toHaveBeenCalledExactlyOnceWith({
      ...session,
      state: 'execution',
    });
    expect(fixture.resolveQuestion).toHaveBeenCalledExactlyOnceWith(
      session.sessionId,
      'workbench-execution:question-1',
      { kind: 'write', text: answer.text },
      session.projectPath,
    );

    // allow: false with persistSessionExecution: true must NOT escalate to execution mode
    fixture.answer.mockResolvedValueOnce(authority);
    fixture.refresh.mockResolvedValueOnce(authority);
    fixture.resolveQuestion.mockReturnValueOnce({ kind: 'write', text: '暂不执行' });
    await expect(
      invoke(WORKBENCH_CHANNELS.answerExecution, {
        ...session,
        id: 'answer-deny',
        questionId: 'question-1',
        text: '暂不执行',
        allow: false,
        expectedRevision: 3,
        persistSessionExecution: true,
      }),
    ).resolves.toEqual(authority);
    expect(fixture.setMode).toHaveBeenCalledOnce();

    // discuss / plan sessions must refuse persistSessionExecution escalation before touching host
    fixture.runtime.mockReturnValueOnce({
      refreshWorkbenchAuthority: fixture.refresh,
      resolveQuestion: fixture.resolveQuestion,
      getSession: () => ({
        id: session.sessionId,
        permissionMode: 'discussion',
        capabilityMode: 'discuss',
      }),
    });
    await expect(invoke(WORKBENCH_CHANNELS.answerExecution, payload)).rejects.toThrow(
      'workbench-restricted-session-cannot-escalate',
    );
    fixture.runtime.mockReturnValueOnce({
      refreshWorkbenchAuthority: fixture.refresh,
      resolveQuestion: fixture.resolveQuestion,
      getSession: () => ({
        id: session.sessionId,
        permissionMode: 'discussion',
        capabilityMode: 'plan',
      }),
    });
    await expect(invoke(WORKBENCH_CHANNELS.answerExecution, payload)).rejects.toThrow(
      'workbench-restricted-session-cannot-escalate',
    );
    expect(fixture.answer).toHaveBeenCalledTimes(2);
    expect(fixture.setMode).toHaveBeenCalledOnce();
  });

  it('still refreshes and wakes the approved turn when persistSessionExecution mode switch fails, then rethrows', async () => {
    const order: string[] = [];
    const switchErr = new Error('workbench-mode-switch-transient-failure');
    fixture.answer.mockImplementationOnce(async () => {
      order.push('answer');
      return { ...authority, state: 'execution' as const, revision: 4 };
    });
    fixture.setMode.mockImplementationOnce(async () => {
      order.push('setMode-fail');
      throw switchErr;
    });
    fixture.refresh.mockImplementationOnce(async () => {
      order.push('project');
      return { ...authority, state: 'execution' as const, revision: 4 };
    });
    fixture.resolveQuestion.mockImplementationOnce(() => {
      order.push('resume');
      return { kind: 'write', text: answer.text };
    });

    await expect(
      invoke(WORKBENCH_CHANNELS.answerExecution, {
        ...answer,
        scope,
        persistSessionExecution: true,
      }),
    ).rejects.toBe(switchErr);
    expect(order).toEqual(['answer', 'setMode-fail', 'project', 'resume']);
    expect(fixture.refresh).toHaveBeenCalledExactlyOnceWith(session.sessionId);
    expect(fixture.resolveQuestion).toHaveBeenCalledExactlyOnceWith(
      session.sessionId,
      'workbench-execution:question-1',
      { kind: 'write', text: answer.text },
      session.projectPath,
    );
  });

  it('assertWorkbenchExecutionSuccessor accepts an allowed answer followed by a committed session-manual mode switch and rejects unanchored switches', () => {
    const manualScope = {
      taskId: 'session-manual',
      goal: '会话级持久执行授权',
      targets: [{ domain: 'file' as const, id: '*' }],
      toolIds: ['*'],
      termination: { kind: 'manual' as const, condition: '会话级持久执行' },
    };
    const finalAuthority = {
      version: 1 as const,
      revision: 3,
      workId: 'work-1',
      sessionId: 'session-1',
      state: 'execution' as const,
      grant: {
        questionId: 'manual-mode:sw-1',
        questionEntryId: '12',
        answerEntryId: '12',
        answerText: '人类切换至持久执行模式',
        scope: manualScope,
        grantedAtMs: 300,
      },
    };
    const call = {
      type: 'toolCall' as const,
      id: 'call-1',
      name: 'workbench_request_execution',
      arguments: {
        id: 'q-1',
        text: '允许修改第一章？',
        scope,
        expectedRevision: 0,
      },
    };
    const submissions = new Map<string, Record<string, unknown>>([
      [
        'workbench-question:q-1',
        {
          type: 'write',
          status: 'done',
          entry: 10,
          conversationId: 7,
          requestId: 'workbench-question:q-1',
        },
      ],
      [
        'workbench-answer:a-1',
        {
          type: 'write',
          status: 'done',
          entry: 11,
          conversationId: 7,
          requestId: 'workbench-answer:a-1',
        },
      ],
      [
        'workbench-mode:sw-1',
        {
          type: 'write',
          status: 'done',
          entry: 12,
          conversationId: 7,
          requestId: 'workbench-mode:sw-1',
        },
      ],
    ]);
    const tx = {
      allSync: () => [{ business_id: 'session-1' }],
      getSync: (_sql: string, _convId: number, requestId: string) => {
        const rec = submissions.get(requestId);
        return rec ? { record: JSON.stringify(rec) } : undefined;
      },
    };
    const rows = [
      {
        id: 10,
        record: JSON.stringify({
          id: 10,
          conversationId: 7,
          kind: 'closure.workbench-execution-question',
          data: {
            workId: 'work-1',
            sessionId: 'session-1',
            requestId: 'q-1',
            text: '允许修改第一章？',
            scope,
          },
        }),
      },
      {
        id: 11,
        record: JSON.stringify({
          id: 11,
          conversationId: 7,
          kind: 'closure.workbench-execution-answer',
          data: {
            workId: 'work-1',
            sessionId: 'session-1',
            requestId: 'a-1',
            questionId: 'q-1',
            text: '本会话都允许',
            allow: true,
            scope,
          },
        }),
      },
      {
        id: 12,
        record: JSON.stringify({
          id: 12,
          conversationId: 7,
          kind: 'closure.workbench-mode-switch',
          data: {
            workId: 'work-1',
            sessionId: 'session-1',
            switchId: 'sw-1',
            state: 'execution',
            scope: manualScope,
          },
        }),
      },
      {
        id: 13,
        record: JSON.stringify({
          id: 13,
          conversationId: 7,
          kind: 'pi.tool-result',
          model: [
            {
              role: 'toolResult',
              toolCallId: 'call-1',
              toolName: 'workbench_request_execution',
              isError: false,
              content: [{ type: 'text', text: JSON.stringify(finalAuthority) }],
            },
          ],
        }),
      },
    ];
    expect(() =>
      assertWorkbenchExecutionSuccessor(tx as never, {
        rows,
        calls: [call],
        conversationId: '7',
        originalRequestId: 'write-1',
        projectPath: 'fixture-project',
        authority: finalAuthority,
      }),
    ).not.toThrow();

    // Unanchored mode switch without a preceding allowed answer must fail closed
    expect(() =>
      assertWorkbenchExecutionSuccessor(tx as never, {
        rows: [rows[2]!],
        calls: [],
        conversationId: '7',
        originalRequestId: 'write-1',
        projectPath: 'fixture-project',
        authority: finalAuthority,
      }),
    ).toThrow('native-http-successor-execution-metadata-kind');
  });

  it('guards workbench:cancel-message with mainFrame, strict schema, sandbox policy, and project authority', async () => {
    const cancelInput = { ...session, messageId: 'message-7', submissionId: '42' };
    const cancelResult = { cancelled: true as const, messageId: 'message-7', submissionId: '42' };
    fixture.cancelMessage.mockResolvedValueOnce(cancelResult);

    await expect(invoke(WORKBENCH_CHANNELS.cancelMessage, cancelInput)).resolves.toEqual(
      cancelResult,
    );
    expect(fixture.authorize).toHaveBeenCalledWith(expect.anything(), session.projectPath);
    expect(fixture.cancelMessage).toHaveBeenCalledExactlyOnceWith(cancelInput);

    // Rejects untrusted frame, extra fields, empty messageId, and 00000 showcase sandbox before host
    await expect(
      invoke(WORKBENCH_CHANNELS.cancelMessage, cancelInput, event(false)),
    ).rejects.toThrow('workbench:untrusted-frame');
    await expect(
      invoke(WORKBENCH_CHANNELS.cancelMessage, { ...cancelInput, grant: true }),
    ).rejects.toThrow();
    await expect(
      invoke(WORKBENCH_CHANNELS.cancelMessage, { ...session, messageId: '' }),
    ).rejects.toThrow();
    await expect(
      invoke(WORKBENCH_CHANNELS.cancelMessage, {
        projectPath: 'C:/tmp/showcase-sandbox/magical-girl-rice-shower',
        sessionId: session.sessionId,
        messageId: 'message-7',
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    expect(fixture.cancelMessage).toHaveBeenCalledOnce();
  });
});
