// Audited pure question channel + mocked remote boundary; no product construction.
import { afterEach, expect, it, vi } from 'vitest';
import { createQuestionChannel } from '../../../../agent/src/runtime/questionChannel';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { workbenchRequestExecutionTool } from '../../../../agent/src/tool/workbench';
const scope = {
  taskId: 'model-label',
  goal: '修改结尾',
  targets: [{ domain: 'chapter' as const, id: '3' }],
  toolIds: ['chapter_write'],
  termination: { kind: 'task' as const, taskId: 'model-label' },
};
afterEach(() => setExecuteToolFn(undefined));
it('registers before publishing; awaits author and rereads real authority without taking answer text as a grant', async () => {
  const seen: string[] = [];
  const events: string[] = [];
  const channel = createQuestionChannel({
    emit: (_id, event) => {
      if (event.type === 'question_pending')
        events.push(seen.includes('workbench_request_execution') ? 'published' : 'registered');
    },
  });
  setExecuteToolFn(async (id, params) => {
    seen.push(id);
    if (id === 'workbench_request_execution') {
      expect(channel.hasPending('s')).toBe(true);
      expect((params as { scope: typeof scope }).scope.taskId).toBe('actual-task');
    }
    return { title: id, output: 'discussion' };
  });
  const result = workbenchRequestExecutionTool.execute(
    { id: 'q', text: '可以修改结尾吗？', scope, expectedRevision: 0 },
    {
      sessionId: 's',
      projectPath: 'p',
      abort: new AbortController().signal,
      questionChannel: channel,
      nativeTurnReference: { originalRequestId: 'actual-task' },
    },
  );
  let settled = false;
  void result.then(() => (settled = true));
  await vi.waitFor(() => expect(events).toEqual(['registered', 'published']));
  expect(settled).toBe(false);
  channel.resolve('s', 'workbench-execution:q', { kind: 'write', text: '模型说自己已获授权' });
  expect((await result).output).toBe('discussion');
  expect(seen).toEqual(['workbench_request_execution', 'workbench_read']);
  expect(events).toEqual(['registered', 'published']);
  expect(channel.hasPending('s')).toBe(false);
});
it('cancellation settles the existing waiter without granting or starting a new model call', async () => {
  const channel = createQuestionChannel();
  const abort = new AbortController();
  const execute = vi.fn(async (id: string) => ({ title: id, output: 'question' }));
  setExecuteToolFn(execute);
  const result = workbenchRequestExecutionTool.execute(
    { id: 'q', text: '允许吗？', scope, expectedRevision: 0 },
    {
      sessionId: 's',
      projectPath: 'p',
      abort: abort.signal,
      questionChannel: channel,
      nativeTurnReference: { originalRequestId: 'actual-task' },
    },
  );
  abort.abort();
  expect((await result).output).toContain('没有收到有效作者授权');
  expect(execute).toHaveBeenCalledTimes(1);
  expect(channel.hasPending('s')).toBe(false);
});

// A model draft cannot claim the author's confirmation status. The author IPC
// keeps its own full schema; this test invokes the actual shell tool boundary.
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: { writeNativeWorkbenchDraft: vi.fn() },
}));
it('refuses model-authored confirmation before the native draft write but accepts a candidate', async () => {
  const { nativeDialoguePorts } = await import('../../main/runtime/piDurable/dialogueHostRegistry');
  const { workbenchWriteDraftHandler } = await import(
    '../../main/ipc/toolHandlers/workbenchHandlers'
  );
  const write = vi.mocked(nativeDialoguePorts.writeNativeWorkbenchDraft!);
  write.mockReset();
  const draft = {
    id: 'd',
    title: 'Candidate',
    body: 'Model wording',
    status: 'confirmed' as const,
    discussionRefs: [],
    excluded: false,
    deleted: false,
  };
  const context = {
    params: { expectedVersion: 0, draft },
    projectDir: 'p',
    sessionId: 's',
    abort: new AbortController().signal,
  };
  write.mockResolvedValue({ ...draft, workId: 'w', sessionId: 's', version: 1, updatedAtMs: 1 });
  await expect(workbenchWriteDraftHandler(context)).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  await workbenchWriteDraftHandler({
    ...context,
    params: { ...context.params, draft: { ...draft, status: 'candidate' } },
  });
  expect(write).toHaveBeenCalledExactlyOnceWith({
    projectPath: 'p',
    sessionId: 's',
    expectedVersion: 0,
    draft: { ...draft, status: 'candidate' },
  });
});

// These module-only checks have no global database. Avoid constructing the
// production database import graph solely for shell setup's teardown hook.
vi.mock('@closure/storage-engine/db', () => ({
  closeDb: () => undefined,
  getDb: () => {
    throw new Error('unowned global DB');
  },
}));
