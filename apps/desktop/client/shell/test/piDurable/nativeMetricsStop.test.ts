import { describe, expect, it } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { estimatePreparedContextUsage } from '@closure/pi-runtime-host/runtime/piDurable/preparedContextUsage';
import { classifyNativeToolErrorSuffix } from '@closure/pi-runtime-host/runtime/piDurable/toolErrorRounds';

describe('prepared native request estimate', () => {
  it('estimates actual request content without treating past or partial usage as a measurement', () => {
    const messages = [
      { role: 'user', content: 'abcd', timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'efgh' }],
        timestamp: 2,
        stopReason: 'stop',
        usage: { totalTokens: 999999, input: 999999, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ] as Message[];
    expect(estimatePreparedContextUsage({ messages })).toEqual({
      // pi-ai 1.3.0 estimateMessageTokens：CHARS_PER_TOKEN 4→3.5 且逐消息向上取整
      // ——ceil(4/3.5)=2/消息 ×2=4。意图不变：999999 的 past/partial usage 不参与计量。
      usedTokens: 4,
      windowTokens: null,
      redlinePercent: 100,
      provenance: 'native-prepared-estimate',
    });
  });

  it('includes offered declarations, thinking, call arguments and images', () => {
    const messages = [
      {
        role: 'system',
        content: 'abcd',
        toolsAdded: [{ name: 'x', description: 'd', parameters: { type: 'object' } }],
      },
      {
        role: 'user',
        content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }],
        timestamp: 1,
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'abcd' },
          { type: 'toolCall', id: 'c', name: 'x', arguments: { a: 1 } },
        ],
        timestamp: 2,
      },
    ] as Message[];
    const result = estimatePreparedContextUsage({ messages });
    expect(result.usedTokens).toBeGreaterThan(1203);
    expect(result.windowTokens).toBeNull();
  });

  it('derives the threshold from a supplied verified window and effective native reserve', () => {
    expect(
      estimatePreparedContextUsage({
        messages: [],
        verifiedWindowTokens: 100000,
        compaction: { enabled: true, reserveTokens: 16384 },
      }),
    ).toMatchObject({ windowTokens: 100000, redlinePercent: 83.616, compactionEnabled: true });
    expect(
      estimatePreparedContextUsage({
        messages: [],
        compaction: { enabled: false, reserveTokens: 16384 },
      }),
    ).toMatchObject({ windowTokens: null, redlinePercent: 100, compactionEnabled: false });
  });
});

function suffix(
  errors: boolean[][],
  callIdFor?: (roundIndex: number, callIndex: number) => string,
) {
  const inputId = 10;
  const entries: Array<Record<string, unknown>> = [
    {
      id: inputId,
      conversationId: 1,
      kind: 'pi.user',
      model: [{ role: 'user', content: 'input', timestamp: 1 }],
    },
  ];
  const tasks = new Map<number, Record<string, unknown>>();
  let assistantId = 0;
  let resultEntryIds: number[] = [];
  let taskId = 0;
  const witnessedRounds = new Map<
    number,
    Parameters<typeof classifyNativeToolErrorSuffix>[0]['scope']
  >();
  errors.forEach((round, roundIndex) => {
    assistantId = 20 + roundIndex * 20;
    taskId = 100 + roundIndex;
    const toolTasks = round.map((_, callIndex) => 200 + roundIndex * 10 + callIndex);
    resultEntryIds = round.map((_, callIndex) => assistantId + callIndex + 1);
    witnessedRounds.set(taskId, {
      conversationId: 1,
      submissionId: 5,
      requestId: 'request-A',
      inputEntryId: inputId,
      taskId,
      assistantId,
      resultEntryIds,
    });
    const calls = round.map((_, callIndex) => ({
      type: 'toolCall',
      id: callIdFor?.(roundIndex, callIndex) ?? `call-${roundIndex}-${callIndex}`,
      name: 'lookup',
      arguments: {},
    }));
    entries.push({
      id: assistantId,
      conversationId: 1,
      kind: 'pi.assistant',
      byTaskId: taskId,
      model: [
        { role: 'assistant', content: calls, stopReason: 'toolUse', timestamp: roundIndex + 2 },
      ],
    });
    tasks.set(taskId, {
      id: taskId,
      conversationId: 1,
      kind: 'pi.generation',
      abortRequested: false,
      state:
        roundIndex === errors.length - 1
          ? {
              status: 'running',
              checkpoint: { phase: 'tools', assistant: assistantId, tools: toolTasks, pending: [] },
            }
          : {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: assistantId } },
            },
    });
    round.forEach((isError, callIndex) => {
      const entryId = resultEntryIds[callIndex];
      const call = calls[callIndex];
      entries.push({
        id: entryId,
        conversationId: 1,
        kind: 'pi.tool-result',
        byTaskId: toolTasks[callIndex],
        model: [
          {
            role: 'toolResult',
            toolCallId: call.id,
            toolName: call.name,
            isError,
            content: [{ type: 'text', text: isError ? 'error' : 'ok' }],
            timestamp: roundIndex + 2,
          },
        ],
      });
      tasks.set(toolTasks[callIndex], {
        id: toolTasks[callIndex],
        owner: taskId,
        conversationId: 1,
        kind: 'pi.tool',
        abortRequested: false,
        input: { assistant: assistantId, callId: call.id },
        state: { status: 'terminal', outcome: { status: 'completed', result: { entryId } } },
      });
    });
  });
  return {
    scope: {
      conversationId: 1,
      submissionId: 5,
      requestId: 'request-A',
      inputEntryId: inputId,
      taskId,
      assistantId,
      resultEntryIds,
    },
    entries: entries as unknown as EntryRecord[],
    tasks: tasks as unknown as Parameters<typeof classifyNativeToolErrorSuffix>[0]['tasks'],
    witnessedRounds,
    completeToInput: true,
  };
}

describe('exact committed native all-error suffix', () => {
  it('counts rounds, rather than individual errors', () => {
    expect(classifyNativeToolErrorSuffix(suffix([[true, true, true]]))).toEqual({
      kind: 'continue',
      consecutive: 1,
    });
    expect(classifyNativeToolErrorSuffix(suffix([[true], [true], [true]]))).toEqual({
      kind: 'stop',
      consecutive: 3,
    });
  });

  it('resets on a mixed/success round and reconstructs the current suffix', () => {
    expect(classifyNativeToolErrorSuffix(suffix([[true], [true, false], [true]]))).toEqual({
      kind: 'continue',
      consecutive: 1,
    });
    expect(classifyNativeToolErrorSuffix(suffix([[true], [true], [false]]))).toEqual({
      kind: 'continue',
      consecutive: 0,
    });
  });

  it('refuses missing, duplicate, foreign, empty, aborted and orphaned facts', () => {
    const missing = suffix([[true]]);
    missing.entries.pop();
    expect(classifyNativeToolErrorSuffix(missing)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:result-pairing-incomplete',
    });
    const duplicate = suffix([[true]]);
    duplicate.scope.resultEntryIds.push(duplicate.scope.resultEntryIds[0]);
    expect(classifyNativeToolErrorSuffix(duplicate)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:duplicate-result',
    });
    const foreign = suffix([[true]]);
    foreign.entries[1] = { ...foreign.entries[1], conversationId: 2 } as EntryRecord;
    expect(classifyNativeToolErrorSuffix(foreign)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:foreign-entry',
    });
    expect(classifyNativeToolErrorSuffix(suffix([[]]))).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:empty-or-duplicate-call',
    });
    for (const status of ['aborted', 'orphaned', 'faulted']) {
      const invalid = suffix([[true]]);
      const task = invalid.tasks.get(200)!;
      (invalid.tasks as Map<number, unknown>).set(200, {
        ...task,
        state: { status: 'terminal', outcome: { status } },
      });
      expect(classifyNativeToolErrorSuffix(invalid)).toMatchObject({
        kind: 'unsupported',
        reason: `tool-error-rounds:tool-${status}`,
      });
    }
  });

  it('refuses an exhausted cold prefix, a missing tool owner and stale observed IDs', () => {
    const exhausted = suffix([[true], [true]]);
    exhausted.entries.shift();
    exhausted.completeToInput = false;
    expect(classifyNativeToolErrorSuffix(exhausted)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:scan-exhausted',
    });
    const noTask = suffix([[true]]);
    (noTask.tasks as Map<number, unknown>).delete(200);
    expect(classifyNativeToolErrorSuffix(noTask)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:tool-ownership',
    });
    const old = suffix([[true]]);
    old.scope.resultEntryIds[0]++;
    expect(classifyNativeToolErrorSuffix(old)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:current-result-ids-mismatch',
    });
  });

  it('accepts a genuine thrown tool error carrying its native failed outcome and result', () => {
    const thrown = suffix([[true]]);
    const task = thrown.tasks.get(200)!;
    (thrown.tasks as Map<number, unknown>).set(200, {
      ...task,
      state: {
        status: 'terminal',
        outcome: { status: 'failed', error: { message: 'threw' }, result: { entryId: 21 } },
      },
    });
    expect(classifyNativeToolErrorSuffix(thrown)).toEqual({ kind: 'continue', consecutive: 1 });
  });

  it('refuses missing/foreign prior origin witnesses and intervening native inputs', () => {
    const missing = suffix([[true], [true]]);
    missing.witnessedRounds.delete(100);
    expect(classifyNativeToolErrorSuffix(missing)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:round-origin-witness-missing',
    });
    const foreign = suffix([[true], [true]]);
    foreign.witnessedRounds.set(100, {
      ...foreign.witnessedRounds.get(100)!,
      requestId: 'foreign-request',
    });
    expect(classifyNativeToolErrorSuffix(foreign)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:round-origin-witness-missing',
    });
    const intervening = suffix([[true]]);
    intervening.entries.push({
      id: 15,
      conversationId: 1,
      kind: 'pi.user',
      model: [{ role: 'user', content: 'foreign input', timestamp: 2 }],
    } as unknown as EntryRecord);
    expect(classifyNativeToolErrorSuffix(intervening)).toMatchObject({
      kind: 'unsupported',
      reason: 'tool-error-rounds:intervening-input',
    });
  });

  it('retains the suffix across a zero-tool error from an already proved request task', () => {
    const input = suffix([[true], [true], [true]]);
    input.entries.push({
      id: 38,
      conversationId: 1,
      kind: 'pi.assistant',
      byTaskId: 101,
      model: [{ role: 'assistant', content: [], stopReason: 'error', timestamp: 3 }],
    } as unknown as EntryRecord);
    expect(classifyNativeToolErrorSuffix(input)).toEqual({ kind: 'stop', consecutive: 3 });
  });

  it('BUG-P1-35: groups same-epoch parallel ACP tool calls into one logical round and still stops on 3 separate failing epochs', () => {
    // 5 parallel calls in epoch:0 (2 ok + 3 failed) must NOT trip consecutive >= 3
    const mixedEpoch = suffix(
      [[false], [false], [true], [true], [true]],
      (r) => `request-A:epoch:0:acp:tool:${r + 1}`,
    );
    expect(classifyNativeToolErrorSuffix(mixedEpoch)).toEqual({
      kind: 'continue',
      consecutive: 0,
    });

    // 5 parallel calls in epoch:0 ALL failed count as 1 failed round, not 5
    const allFailedSingleEpoch = suffix(
      [[true], [true], [true], [true], [true]],
      (r) => `request-A:epoch:0:acp:tool:${r + 1}`,
    );
    expect(classifyNativeToolErrorSuffix(allFailedSingleEpoch)).toEqual({
      kind: 'continue',
      consecutive: 1,
    });

    // 3 genuinely separate epochs (epoch:0, epoch:1, epoch:2) all failing MUST trip stop fail-closed
    const threeSeparateEpochs = suffix(
      [[true], [true], [true], [true], [true]],
      (r) => `request-A:epoch:${r < 2 ? 0 : r < 4 ? 1 : 2}:acp:tool:${r + 1}`,
    );
    expect(classifyNativeToolErrorSuffix(threeSeparateEpochs)).toEqual({
      kind: 'stop',
      consecutive: 3,
    });

    // Mixed epoch:1 (1 ok + 1 err) resets suffix before failing epoch:2
    const resetAcrossEpochs = suffix(
      [[true], [false], [true], [true]],
      (r) => `request-A:epoch:${r === 0 ? 0 : r <= 2 ? 1 : 2}:acp:tool:${r + 1}`,
    );
    expect(classifyNativeToolErrorSuffix(resetAcrossEpochs)).toEqual({
      kind: 'continue',
      consecutive: 1,
    });
  });
});
