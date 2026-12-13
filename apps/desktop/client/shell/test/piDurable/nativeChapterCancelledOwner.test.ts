import { describe, expect, it } from 'vitest';
import { canonicalJsonHash } from '../../main/runtime/storeRuntimeCore';
import { PREPARATION_ORIGIN_MEMO } from '../../main/runtime/piDurable/nativePreparationWitness';
import {
  qualifyNativeAcceptedToolProducer,
  readNativeCancelledChapterOwner,
} from '../../main/runtime/piDurable/nativeOriginalRequestWitness';

function original() {
  const params = { episodeId: 'owned-episode' };
  const hash = canonicalJsonHash(params);
  return {
    conversationId: '2',
    originalRequestId: 'author-original',
    submissionId: 3,
    inputEntryId: 4,
    taskId: 5,
    toolTaskId: 7,
    paramsHash: hash,
    callArgumentsHash: hash,
    occurrence: {
      kind: 'live-tool' as const,
      sourceMessageId: 'pi@6',
      callId: 'original-call',
      callIndex: 0,
      toolName: 'write_chapter',
    },
    preparedOrigin: {
      version: 1,
      conversationId: 2,
      submissionId: 3,
      requestId: 'author-original',
      inputEntryId: 4,
      taskId: 5,
    },
    submission: {
      id: 3,
      type: 'input',
      status: 'placed',
      entry: 4,
      conversationId: 2,
      requestId: 'author-original',
    },
    inputEntry: { id: 4, kind: 'pi.user', conversationId: 2 },
    assistant: {
      id: 6,
      kind: 'pi.assistant',
      byTaskId: 5,
      conversationId: 2,
      model: [
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'original-call', name: 'write_chapter', arguments: params },
          ],
        },
      ],
    },
    generation: {
      id: 5,
      kind: 'pi.generation',
      conversationId: 2,
      abortRequested: true,
      state: { status: 'terminal', outcome: { status: 'aborted' } },
    },
    tool: {
      id: 7,
      kind: 'pi.tool',
      owner: 5,
      conversationId: 2,
      abortRequested: true,
      input: { assistant: 6, callId: 'original-call' },
      state: { status: 'terminal', outcome: { status: 'aborted' } },
    },
    result: undefined,
  };
}
describe('cancelled chapter metadata witness is never execution authority', () => {
  it('proves exact cancelled original facts while the ordinary accepted-tool path still refuses', () => {
    const input = original();
    expect(readNativeCancelledChapterOwner(input)).toEqual({ kind: 'cancelled-chapter-owner' });
    expect(() => qualifyNativeAcceptedToolProducer(input)).toThrow(
      'accepted-tool-generation-unavailable',
    );
  });
  it('keeps the forward running-tool state separate from the cold terminal-only reader', () => {
    const input = original();
    input.tool.state.status = 'running';
    expect(() => readNativeCancelledChapterOwner(input)).toThrow(
      'cancelled-chapter-owner-unavailable',
    );
    expect(readNativeCancelledChapterOwner(input, true)).toEqual({
      kind: 'cancelled-chapter-owner',
    });
    expect(() => qualifyNativeAcceptedToolProducer(input)).toThrow();
    input.tool.abortRequested = false;
    expect(() => readNativeCancelledChapterOwner(input, true)).toThrow();
  });
  it.each(['valid', 'assistant', 'tool-list', 'memo', 'abort'] as const)(
    'forward waiting/tools %s preserves exact cancelled capture facts',
    (kind) => {
      const input = original();
      const generation = {
        ...input.generation,
        state: { status: 'waiting', checkpoint: { phase: 'tools', assistant: 6, tools: [7] } },
        memos: { [PREPARATION_ORIGIN_MEMO]: { ...input.preparedOrigin } },
      };
      const candidate = {
        ...input,
        generation,
        tool: { ...input.tool, state: { status: 'running' } },
      };
      if (kind === 'assistant') generation.state.checkpoint.assistant++;
      if (kind === 'tool-list') generation.state.checkpoint.tools = [8];
      if (kind === 'memo') generation.memos[PREPARATION_ORIGIN_MEMO].taskId++;
      if (kind === 'abort') generation.abortRequested = false;
      expect(() => readNativeCancelledChapterOwner(candidate)).toThrow();
      if (kind === 'valid')
        expect(readNativeCancelledChapterOwner(candidate, true)).toEqual({
          kind: 'cancelled-chapter-owner',
        });
      else expect(() => readNativeCancelledChapterOwner(candidate, true)).toThrow();
    },
  );
  it.each([
    'completed',
    'error',
    'running',
    'not-abort-requested',
    'foreign-owner',
    'foreign-conversation',
    'wrong-call',
    'wrong-index',
    'wrong-assistant',
    'wrong-input',
    'wrong-submission',
    'wrong-origin',
    'different-arguments',
    'wrong-tool-name',
  ] as const)('refuses %s with no execution-shaped witness', (kind) => {
    const input = original();
    if (kind === 'completed' || kind === 'error') input.tool.state.outcome.status = kind;
    if (kind === 'running') input.tool.state.status = 'running';
    if (kind === 'not-abort-requested') input.tool.abortRequested = false;
    if (kind === 'foreign-owner') input.tool.owner++;
    if (kind === 'foreign-conversation') input.tool.conversationId++;
    if (kind === 'wrong-call') input.occurrence.callId = 'another-call';
    if (kind === 'wrong-index') input.occurrence.callIndex = 1;
    if (kind === 'wrong-assistant') input.assistant.byTaskId++;
    if (kind === 'wrong-input') input.inputEntry.id++;
    if (kind === 'wrong-submission') input.submission.requestId = 'foreign';
    if (kind === 'wrong-origin') input.preparedOrigin.taskId++;
    if (kind === 'different-arguments')
      input.assistant.model[0].content[0].arguments.episodeId = 'changed';
    if (kind === 'wrong-tool-name') input.occurrence.toolName = 'other_tool';
    expect(() => readNativeCancelledChapterOwner(input)).toThrow();
  });
});
