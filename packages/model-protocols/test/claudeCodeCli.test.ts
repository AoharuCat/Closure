import { describe, expect, it, vi } from 'vitest';
import type { CliTurnCallbacks, GenerationMessage } from '@closure/shared-contracts';
import { ClaudeEventStream, CLAUDE_CALL_TOKEN } from '../src/claudeCodeCli/protocol';
import { ClaudeInvocationUsage } from '../src/claudeCodeCli/usage';
import { composeClaudeInput, claudeThinking } from '../src/claudeCodeCli/transcript';

function fixture(
  onAssistant: CliTurnCallbacks['onAssistant'] = async (batch) =>
    batch.toolCalls.map((call) => ({ id: call.id, output: 'ok', isError: false })),
  maxRounds = 3,
) {
  const callbacks = {
    onAssistant: vi.fn(onAssistant),
    onDelta: vi.fn(),
    onUsage: vi.fn(),
    onVisibleRound: vi.fn(),
  };
  const batches = vi.fn();
  const events = new ClaudeEventStream(callbacks, maxRounds, batches);
  const stream = (event: object) =>
    events.accept({ type: 'stream_event', session_id: 'session', event });
  return { events, callbacks, batches, stream };
}
const start = (id: string) => ({
  type: 'message_start',
  message: { id, usage: { input_tokens: 10, output_tokens: 999, cache_read_input_tokens: 2 } },
});
describe('Claude SDK event mapping', () => {
  const terminalUsage = {
    input_tokens: 10,
    output_tokens: 130,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const successResult = () => ({
    type: 'result',
    subtype: 'success',
    result: 'answer',
    usage: terminalUsage,
    modelUsage: {
      model: {
        inputTokens: 10,
        outputTokens: 130,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    },
  });
  const terminalAssistant = () => ({
    type: 'assistant',
    message: {
      id: 'response',
      model: 'model',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'answer' }],
    },
  });
  it('retains validated result-only usage for the fulfilled owner without an active callback; failure flush is exact and idempotent', async () => {
    const f = fixture();
    f.events.accept(terminalAssistant());
    expect(f.events.accept(successResult())).toMatchObject({ terminal: true, text: 'answer' });
    await f.events.drain();
    expect(f.events.usage.snapshot()).toMatchObject({ totalTokens: 140 });
    expect(f.events.usageComplete).toBe(true);
    expect(f.callbacks.onUsage).not.toHaveBeenCalled();
    f.events.flushUsage();
    f.events.flushUsage();
    expect(f.callbacks.onUsage).toHaveBeenCalledOnce();
    expect(f.callbacks.onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalTokens: 140 }),
      'claude-usage:1',
    );
  });
  it('publishes received usage immediately when result validation fails, without a successful terminal or tool effect', () => {
    const f = fixture();
    expect(() => f.events.accept(successResult())).toThrow('claude-cli-success-without-assistant');
    expect(f.callbacks.onUsage).toHaveBeenCalledOnce();
    expect(f.callbacks.onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalTokens: 140 }),
      'claude-usage:1',
    );
    expect(f.events.usageComplete).toBe(false);
    expect(f.callbacks.onAssistant).not.toHaveBeenCalled();
  });
  it('does not buffer a successful-looking result while its real native batch is still awaiting a reply', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture(async (batch) => {
      await held;
      return batch.toolCalls.map((call) => ({
        id: call.id,
        output: 'native reply',
        isError: false,
      }));
    });
    try {
      f.events.accept({
        type: 'assistant',
        message: {
          id: 'response',
          model: 'model',
          stop_reason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'owned-call', name: 'mcp__closure__read_fixture', input: {} },
          ],
        },
      });
      f.stream({ type: 'message_stop' });
      await Promise.resolve();
      expect(f.events.checkpoint.pendingHostBatches).toBe(1);
      f.events.accept(successResult());
      expect(f.callbacks.onUsage).toHaveBeenCalledOnce();
      expect(f.callbacks.onUsage).toHaveBeenCalledWith(
        expect.objectContaining({ totalTokens: 140 }),
        'claude-usage:1',
      );
      expect(f.events.checkpoint.pendingHostBatches).toBe(1);
      expect(f.callbacks.onAssistant).toHaveBeenCalledOnce();
    } finally {
      release();
      await f.events.drain();
    }
  });
  it('accepts only pinned heartbeats of a complete known Closure batch without a round, result or successor grant', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture(async (batch) => {
      await held;
      return batch.toolCalls.map((call) => ({
        id: call.id,
        output: 'native reply',
        isError: false,
      }));
    });
    f.stream(start('response'));
    for (const [index, id] of ['call-a', 'call-b'].entries())
      f.stream({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id, name: 'mcp__closure__read_fixture', input: {} },
      });
    f.stream({ type: 'message_stop' });
    await Promise.resolve();
    const heartbeat = (parent: string, ordinal: number) => ({
      type: 'tool_progress',
      uuid: `${parent}-frame-${ordinal}`,
      session_id: 'session',
      parent_tool_use_id: parent,
      tool_use_id: `${parent}-heartbeat-${ordinal}`,
      tool_name: 'mcp__closure__read_fixture',
      elapsed_time_seconds: (ordinal + 1) * 30,
      heartbeat: true,
    });
    f.events.accept(heartbeat('call-a', 0));
    f.events.accept(heartbeat('call-a', 0));
    f.events.accept(heartbeat('call-b', 0));
    f.events.accept(heartbeat('call-a', 1));
    expect(f.callbacks.onVisibleRound.mock.calls).toEqual([['response']]);
    expect(f.callbacks.onAssistant).toHaveBeenCalledOnce();
    expect(f.events.checkpoint.pendingHostBatches).toBe(1);
    expect(f.callbacks.onDelta).not.toHaveBeenCalled();
    expect(() => f.stream(start('early'))).toThrow('successor-before-host-reply');
    expect(() =>
      f.events.accept({ ...heartbeat('call-a', 0), uuid: 'new-replayed-ordinal' }),
    ).toThrow('tool-progress-replayed');
    release();
    await f.events.drain();
    f.stream(start('next'));
  });
  it('rejects unbound, foreign, malformed or genuine-child progress even when an original tool is waiting', async () => {
    const prepare = () => {
      const f = fixture(async () => new Promise(() => undefined));
      f.stream(start('response'));
      f.stream({
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call',
          name: 'mcp__closure__read_fixture',
          input: {},
        },
      });
      f.stream({ type: 'message_stop' });
      return f;
    };
    const frame = {
      type: 'tool_progress',
      uuid: 'heartbeat',
      session_id: 'session',
      parent_tool_use_id: 'call',
      tool_use_id: 'call-heartbeat-0',
      tool_name: 'mcp__closure__read_fixture',
      elapsed_time_seconds: 30,
      heartbeat: true,
    };
    for (const patch of [
      { parent_tool_use_id: 'foreign' },
      { tool_use_id: 'foreign-heartbeat-0' },
      { tool_name: 'Bash' },
      { tool_name: 'mcp__private__read_fixture' },
      { tool_name: 'mcp__closure__other' },
      { heartbeat: false },
      { session_id: 'foreign' },
      { uuid: '' },
      { elapsed_time_seconds: -1 },
      { tool_use_id: 'call-heartbeat-01' },
      { subagent_type: 'general-purpose' },
      { subagent_retry: {} },
      { repl_call: {} },
      { parent_agent_id: 'agent' },
    ]) {
      const f = prepare();
      await Promise.resolve();
      expect(() => f.events.accept({ ...frame, ...patch })).toThrow('tool-progress-unqualified');
      expect(f.callbacks.onAssistant).toHaveBeenCalledOnce();
      expect(f.callbacks.onVisibleRound.mock.calls).toEqual([['response']]);
    }
    expect(() => fixture().events.accept(frame)).toThrow('tool-progress-unqualified');
    for (const child of [
      { type: 'assistant', parent_tool_use_id: 'call' },
      { type: 'stream_event', parent_tool_use_id: 'call' },
      { type: 'user', parent_tool_use_id: 'call' },
      { type: 'system', subtype: 'task_started', task_type: 'local_agent' },
      { type: 'system', subtype: 'task_started', task_type: 'local_bash' },
    ])
      expect(() => prepare().events.accept(child)).toThrow('unexpected-subagent');
  });
  it('does not reuse a heartbeat correlation across a terminal or another invocation', async () => {
    const f = fixture();
    f.stream(start('response'));
    f.stream({
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'call',
        name: 'mcp__closure__read_fixture',
        input: {},
      },
    });
    f.stream({ type: 'message_stop' });
    await f.events.drain();
    f.events.accept({ type: 'result', subtype: 'success' });
    const heartbeat = {
      type: 'tool_progress',
      uuid: 'late',
      session_id: 'session',
      parent_tool_use_id: 'call',
      tool_use_id: 'call-heartbeat-0',
      tool_name: 'mcp__closure__read_fixture',
      elapsed_time_seconds: 30,
      heartbeat: true,
    };
    expect(() => f.events.accept(heartbeat)).toThrow('tool-progress-unqualified');
    expect(() => fixture().events.accept(heartbeat)).toThrow('tool-progress-unqualified');
  });
  it('refuses a successor which closes a non-streamed tool batch and retains its observed input usage', async () => {
    const f = fixture(async () => new Promise(() => undefined));
    f.events.accept({
      type: 'assistant',
      message: {
        id: 'first',
        content: [{ type: 'tool_use', id: 'call', name: 'mcp__closure__read_fixture', input: {} }],
        usage: { input_tokens: 10 },
      },
    });
    expect(() =>
      f.stream({ type: 'message_start', message: { id: 'early', usage: { input_tokens: 7 } } }),
    ).toThrow('successor-before-host-reply');
    expect(f.events.usage.snapshot()).toMatchObject({ promptTokens: 17 });
    await Promise.resolve();
    expect(f.callbacks.onAssistant).toHaveBeenCalledOnce();
    expect(f.callbacks.onVisibleRound).toHaveBeenCalledExactlyOnceWith('first');
  });
  it('closes one complete parallel batch after split JSON, and holds successor until host admission', async () => {
    let release: (() => void) | undefined;
    const host = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture(async (batch) => {
      await host;
      return batch.toolCalls.map((call) => ({ id: call.id, output: call.id, isError: false }));
    });
    f.stream(start('response'));
    for (const [index, id] of ['call-a', 'call-b'].entries()) {
      f.stream({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id, name: 'mcp__closure__read_fixture', input: {} },
      });
      f.stream({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: '{"文' },
      });
      f.stream({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: '章":"一"}' },
      });
      f.events.accept({
        type: 'assistant',
        uuid: id,
        session_id: 'session',
        message: {
          id: 'response',
          content: [
            { type: 'tool_use', id, name: 'mcp__closure__read_fixture', input: { 文章: '一' } },
          ],
        },
      });
    }
    expect(f.callbacks.onAssistant).not.toHaveBeenCalled();
    f.stream({ type: 'message_stop' });
    await Promise.resolve();
    expect(f.callbacks.onAssistant).toHaveBeenCalledTimes(1);
    expect(f.callbacks.onAssistant.mock.calls[0][0].toolCalls).toEqual([
      { id: 'call-a', name: 'read_fixture', arguments: { 文章: '一' } },
      { id: 'call-b', name: 'read_fixture', arguments: { 文章: '一' } },
    ]);
    expect(() => f.stream(start('premature-successor'))).toThrow('successor-before-host-reply');
    release?.();
    await f.events.drain();
    f.stream(start('successor'));
  });
  it('preserves streamed text/reasoning without repeating the SDK completed-block frame', () => {
    const f = fixture();
    f.stream(start('response'));
    f.stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    f.stream({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: '你好\n**正文**' },
    });
    f.stream({
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'thinking', thinking: '' },
    });
    f.stream({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'thinking_delta', thinking: '公开推理' },
    });
    f.events.accept({
      type: 'assistant',
      message: {
        id: 'response',
        content: [{ type: 'text', text: '你好\n**正文**' }],
        usage: { input_tokens: 10, output_tokens: 999 },
      },
    });
    f.stream({ type: 'message_delta', usage: { output_tokens: 5 } });
    f.stream({ type: 'message_stop' });
    expect(f.callbacks.onDelta.mock.calls).toEqual([
      ['text', '你好\n**正文**'],
      ['reasoning', '公开推理'],
    ]);
    expect(
      f.events.accept({
        type: 'result',
        uuid: 'final',
        subtype: 'success',
        result: '你好\n**正文**',
        usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 },
      })?.text,
    ).toBe('你好\n**正文**');
    expect(f.events.usage.snapshot()).toEqual({
      promptTokens: 12,
      completionTokens: 5,
      totalTokens: 17,
      cacheReadTokens: 2,
    });
  });
  it('preserves initial text exactly once and qualifies only the known delta-only SDK terminal projection', () => {
    const f = fixture();
    f.stream(start('response'));
    f.stream({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: 'initial:' },
    });
    f.stream({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'suffix' },
    });
    f.events.accept({
      type: 'assistant',
      message: { id: 'response', content: [{ type: 'text', text: 'suffix' }] },
    });
    f.stream({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 5 },
    });
    f.stream({ type: 'message_stop' });
    expect(f.callbacks.onDelta.mock.calls).toEqual([
      ['text', 'initial:'],
      ['text', 'suffix'],
    ]);
    expect(f.events.accept({ type: 'result', subtype: 'success', result: 'suffix' })?.text).toBe(
      'initial:suffix',
    );
    expect(f.events.accumulatedText).toBe('initial:suffix');
    expect(f.callbacks.onVisibleRound).toHaveBeenCalledExactlyOnceWith('response');
  });
  it('keeps exact initial text in both counted continuation responses and refuses an unrelated terminal without dropping the prefix', () => {
    for (const terminal of ['tail', 'initial-tail', 'prefix-initial-tail', 'unrelated']) {
      const f = fixture();
      const response = (id: string, initial: string, delta: string, stop: string) => {
        f.stream(start(id));
        f.stream({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: initial },
        });
        f.stream({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: delta },
        });
        f.stream({
          type: 'message_delta',
          delta: { stop_reason: stop },
          usage: { output_tokens: 3 },
        });
        f.stream({ type: 'message_stop' });
      };
      response('prefix', '', 'prefix-', 'max_tokens');
      f.events.accept({
        type: 'user',
        isSynthetic: true,
        message: { role: 'user', content: [{ type: 'text', text: 'SDK continuation' }] },
      });
      response('suffix', 'initial-', 'tail', 'end_turn');
      const finish = () =>
        f.events.accept({
          type: 'result',
          subtype: 'success',
          result: terminal,
          usage: { input_tokens: 20, output_tokens: 6 },
        });
      if (terminal === 'unrelated') expect(finish).toThrow('terminal-text-unqualified');
      else {
        const result = finish();
        expect(result?.continuedText ?? result?.text).toBe('prefix-initial-tail');
      }
      expect(f.events.accumulatedText).toBe('prefix-initial-tail');
      expect(f.events.usage.snapshot()).toMatchObject({
        promptTokens: 24,
        completionTokens: 6,
        cacheReadTokens: 4,
      });
      expect(f.callbacks.onVisibleRound.mock.calls).toEqual([['prefix'], ['suffix']]);
      expect(f.callbacks.onAssistant).not.toHaveBeenCalled();
    }
  });
  it('refuses known unsafe SDK continuation history while retaining exact observed text and usage', () => {
    for (const [initial, delta] of [
      ['initial:', 'suffix'],
      ['', 'isolated:\uD83D'],
      ['', 'isolated:\uDE00'],
    ]) {
      const f = fixture();
      f.stream(start('response'));
      f.stream({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: initial },
      });
      f.stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: delta },
      });
      f.stream({
        type: 'message_delta',
        delta: { stop_reason: 'max_tokens' },
        usage: { output_tokens: 6 },
      });
      expect(() => f.stream({ type: 'message_stop' })).toThrow('continuation-history-unqualified');
      expect(f.events.accumulatedText).toBe(initial + delta);
      expect(f.events.usage.snapshot()).toMatchObject({ promptTokens: 12, completionTokens: 6 });
      expect(f.callbacks.onAssistant).not.toHaveBeenCalled();
    }
  });
  it('refuses forged token, malformed JSON, foreign calls, subagents and conflicting replay', () => {
    for (const block of [
      {
        type: 'tool_use',
        id: 'x',
        name: 'mcp__closure__read_fixture',
        input: { [CLAUDE_CALL_TOKEN]: 'forged' },
      },
      { type: 'tool_use', id: 'x', name: 'Bash', input: {} },
      { type: 'tool_use', id: 'x', name: 'mcp__private__read_fixture', input: {} },
    ]) {
      const f = fixture();
      f.events.accept({ type: 'assistant', message: { id: 'response', content: [block] } });
      expect(() => f.events.accept({ type: 'result', subtype: 'success' })).toThrow();
      expect(f.callbacks.onAssistant).not.toHaveBeenCalled();
    }
    const bad = fixture();
    bad.stream(start('response'));
    bad.stream({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'x', name: 'mcp__closure__read_fixture', input: {} },
    });
    bad.stream({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{broken' },
    });
    expect(() => bad.stream({ type: 'message_stop' })).toThrow('tool-json-invalid');
    expect(() =>
      fixture().events.accept({ type: 'assistant', parent_tool_use_id: 'parent' }),
    ).toThrow('unexpected-subagent');
    const duplicate = fixture();
    const frame = {
      type: 'assistant',
      uuid: 'a',
      message: { id: 'response', content: [{ type: 'text', text: 'same' }] },
    };
    duplicate.events.accept(frame);
    duplicate.events.accept(frame);
    expect(() =>
      duplicate.events.accept({ ...frame, message: { ...frame.message, content: [] } }),
    ).toThrow('conflicting-event');
  });
  it('observes multiple visible rounds beyond the allocation with absent usage and never invents zero', () => {
    const f = fixture(undefined, 1);
    f.events.accept({
      type: 'assistant',
      message: { id: 'first', content: [{ type: 'text', text: 'x' }] },
    });
    f.events.accept({
      type: 'assistant',
      message: { id: 'second', content: [{ type: 'text', text: 'continued' }] },
    });
    expect(f.callbacks.onVisibleRound).toHaveBeenCalledTimes(2);
    expect(f.events.usage.snapshot()).toBeUndefined();
  });
  it('joins only the exact SDK synthetic no-tool capped continuation, without merging unrelated answers', () => {
    for (const synthetic of [true, false]) {
      const f = fixture();
      const response = (id: string, text: string, stop: string) => {
        f.stream(start(id));
        f.stream({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        f.stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
        f.stream({
          type: 'message_delta',
          delta: { stop_reason: stop },
          usage: { output_tokens: 3 },
        });
        f.stream({ type: 'message_stop' });
      };
      response('prefix', '{"answer":', 'max_tokens');
      f.events.accept({
        type: 'user',
        isSynthetic: synthetic,
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'opaque SDK continuation instruction' }],
        },
      });
      response('suffix', '"complete"}', 'end_turn');
      const final = f.events.accept({
        type: 'result',
        subtype: 'success',
        result: '"complete"}',
        usage: { input_tokens: 20, output_tokens: 6 },
      });
      expect(final?.continuedText).toBe(synthetic ? '{"answer":"complete"}' : undefined);
      expect(f.callbacks.onVisibleRound.mock.calls.map((call) => call[0])).toEqual([
        'prefix',
        'suffix',
      ]);
      expect(f.callbacks.onAssistant).not.toHaveBeenCalled();
    }
  });
  it('maps actual SDK auth/model/quota codes without forwarding provider bodies or treating retraction as append', () => {
    const f = fixture();
    f.events.accept({
      type: 'assistant',
      error: 'authentication_failed',
      message: { id: 'error', content: [{ type: 'text', text: 'secret provider body' }] },
    });
    expect(f.events.accept({ type: 'result', subtype: 'error_during_execution' })?.error).toBe(
      'claude-cli-authentication-failed',
    );
    expect(f.callbacks.onDelta).not.toHaveBeenCalled();
    expect(() =>
      fixture().events.accept({ type: 'assistant', supersedes: ['prior-frame'] }),
    ).toThrow('response-retraction-unavailable');
    expect(() =>
      fixture().events.accept({
        type: 'result',
        subtype: 'success',
        result: 'unqualified terminal',
      }),
    ).toThrow('success-without-assistant');
  });
  it('preserves terminal provider failure and usage without committing a truncated pending tool block', () => {
    const f = fixture();
    f.stream(start('capped-response'));
    f.stream({
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'partial-call',
        name: 'mcp__closure__ask_author',
        input: {},
      },
    });
    f.stream({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"question":' },
    });
    f.events.accept({
      type: 'assistant',
      error: 'max_output_tokens',
      message: {
        id: 'capped-response',
        content: [{ type: 'text', text: 'private provider error body' }],
      },
    });
    expect(
      f.events.accept({
        type: 'result',
        subtype: 'error_during_execution',
        usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 6 },
      }),
    ).toMatchObject({ error: 'claude-cli-max-output-tokens' });
    expect(f.events.usage.snapshot()).toMatchObject({
      promptTokens: 12,
      completionTokens: 6,
      totalTokens: 18,
    });
    expect(f.events.usageComplete).toBe(false);
    expect(f.callbacks.onAssistant).not.toHaveBeenCalled();
    expect(f.callbacks.onDelta).not.toHaveBeenCalled();
  });
});
describe('Claude invocation usage and exact input reconstruction', () => {
  it('deduplicates block IDs, turn totals and cumulative modelUsage, preserving error/crash facts', () => {
    const usage = new ClaudeInvocationUsage();
    usage.observeResponse('a', { input_tokens: 10, output_tokens: 999 }, true);
    usage.observeResponse('a', { input_tokens: 10, output_tokens: 3 }, false);
    usage.observeResponse('a', { input_tokens: 10, output_tokens: 3 }, false);
    usage.observeResponse('b', { input_tokens: 20, output_tokens: 7 }, false);
    expect(
      usage.observeResult(
        { input_tokens: 30, output_tokens: 10 },
        {
          actual: {
            inputTokens: 30,
            outputTokens: 10,
            cacheReadInputTokens: 2,
            cacheCreationInputTokens: 5,
          },
        },
      ),
    ).toEqual({
      promptTokens: 37,
      completionTokens: 10,
      totalTokens: 47,
      cacheReadTokens: 2,
      cacheWriteTokens: 5,
    });
    expect(usage.observeResult({ input_tokens: 0, output_tokens: 0 }, {})).toEqual(
      usage.snapshot(),
    );
    expect(new ClaudeInvocationUsage().observeResult(undefined, undefined)).toBeUndefined();
    expect(
      usage.resultIsComplete(
        { input_tokens: 30, output_tokens: 10 },
        { actual: { inputTokens: 30, outputTokens: 10 } },
      ),
    ).toBe(false);
    expect(
      usage.resultIsComplete(
        {
          input_tokens: 30,
          output_tokens: 10,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 5,
        },
        {
          actual: {
            inputTokens: 30,
            outputTokens: 10,
            cacheReadInputTokens: 2,
            cacheCreationInputTokens: 5,
          },
        },
      ),
    ).toBe(true);
  });
  it('reconstructs exactly the supplied cutoff and preserves ordered original tool args/results and images', () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
    const history: GenerationMessage[] = [
      { role: 'user', content: '作者决定：保留一' },
      {
        role: 'assistant',
        content: '尝试',
        toolCalls: [{ id: 'old', name: 'write_fixture', arguments: '{"章":1}' }],
      },
      { role: 'tool', toolCallId: 'old', content: 'error: rejected' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '据此继续' },
          { type: 'image', image: { b64Json: png, mimeType: 'image/png' } },
        ],
      },
    ];
    const blocks = composeClaudeInput(history);
    expect(blocks[0].type).toBe('text');
    if (blocks[0].type === 'text')
      expect(
        JSON.parse(blocks[0].text.slice(blocks[0].text.indexOf('{'))).committedNativeTranscript,
      ).toEqual(history.slice(0, -1));
    expect(blocks[2]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: png },
    });
    expect(() => composeClaudeInput(history.slice(0, -1))).toThrow('native-input-missing');
    expect(() =>
      composeClaudeInput([
        {
          role: 'user',
          content: [{ type: 'image', image: { b64Json: 'not base64', mimeType: 'image/png' } }],
        },
      ]),
    ).toThrow('invalid-image');
  });
  it('maps explicit thinking controls and rejects unverifiable custom values', () => {
    expect(claudeThinking({ level: 'off' })).toEqual({ thinking: { type: 'disabled' } });
    expect(claudeThinking({ level: 'high' })).toEqual({
      thinking: { type: 'adaptive' },
      effort: 'high',
    });
    expect(claudeThinking({ level: 'custom', custom: '2048' })).toEqual({
      thinking: { type: 'enabled', budgetTokens: 2048 },
    });
    expect(() => claudeThinking({ level: 'custom', custom: 'mystery' })).toThrow(
      'thinking-custom-unsupported',
    );
  });
});
