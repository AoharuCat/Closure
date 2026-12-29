import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  NativeDialoguePorts,
  PiNativeChildInput,
  PiNativeChildResult,
  PiNativeToolExecute,
} from '@closure/shared-contracts';
import { closeAllDbs } from '../src/agent/persistence';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import { createResearchToolBudget, PARALLEL_LIMITS } from '../src/tool/searchBoostParallel';
import type { ExplicitChildTerminal } from '../src/types';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

registerBuiltinTools();
describe('explicit native research child uses the actual face and gateway execution seams', () => {
  let projectPath: string;
  const modelRef = { keyId: 'configured-researcher', modelId: 'configured-model' };
  beforeEach(() => {
    projectPath = mkdtempSync(path.join(tmpdir(), 'search-boost-native-'));
    setTaskSlotResolver((slot) => (slot === 'dispatch' ? modelRef : undefined));
  });
  afterEach(() => {
    setExecuteToolFn(undefined);
    setTaskSlotResolver(undefined);
    closeAllDbs();
    rmBestEffort(projectPath);
  });

  function fixture(
    drive: (
      input: PiNativeChildInput,
      execute: PiNativeToolExecute,
    ) => Promise<PiNativeChildResult>,
  ) {
    const nativeDialogue: NativeDialoguePorts = {
      ...scriptedNativePorts(vi.fn()),
      runNativeChild: vi.fn(drive),
    };
    const runtime = createWorkflowRuntime({ nativeDialogue });
    const session = runtime.createSession({ projectPath, agentName: 'writer', mode: 'auto' });
    return { runtime, session, nativeDialogue };
  }
  function assistant(input: PiNativeChildInput, text: string, round = 1) {
    input.onEvent?.({
      kind: 'assistant',
      messageId: `assistant-${round}`,
      nativeEntryId: String(round),
      text,
      reasoning: 'private reasoning never in report',
      toolCalls: [],
      stopReason: 'stop',
    });
  }

  it('keeps initial and refreshed Summarizer faces empty and rejects a forged actual execute without spending a slot', async () => {
    const remote = vi.fn();
    setExecuteToolFn(remote);
    const hooks = { beforeExecute: vi.fn(), onResult: vi.fn() };
    const { runtime, session } = fixture(async (input, execute) => {
      expect(input.tools).toEqual([]);
      expect(input.toolCandidates).toEqual([]);
      expect(await input.resolveTools?.()).toEqual([]);
      expect(input.modelRef).toEqual(modelRef);
      expect(input.maxRounds).toBe(1);
      const denied = await execute({
        toolName: 'web_search',
        args: { query: 'forged' },
        callId: 'forged',
        sourceMessageId: 'assistant',
        callIndex: 0,
      });
      expect(denied.isError).toBe(true);
      expect(denied.output).toContain('not found');
      assistant(input, 'summary');
      return {
        status: 'completed',
        content: 'summary',
        nativeConversationId: 'native',
        stopReason: 'stop',
        committedRounds: 1,
      };
    });
    const result = await runtime.runAgentWithExplicitSystem(
      session.id,
      'search-boost-summarizer-agent',
      { brief: 'evidence only' },
      { allowedTools: [], maxRounds: 1, researchTools: hooks },
    );
    expect(result.terminal).toMatchObject({ status: 'completed', committedRounds: 1 });
    expect(hooks.beforeExecute).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
  });

  it('wraps only per-invocation definitions; policy denial spends zero, allowed physical tools share the cap', async () => {
    const remote = vi.fn(async () => ({
      title: 'actual',
      output: 'source',
      metadata: { hits: [{ url: 'https://primary.example/', snippet: 'source' }] },
    }));
    setExecuteToolFn(remote);
    const abort = new AbortController();
    const budget = createResearchToolBudget('fast', abort.signal, Date.now() + 10_000);
    const original = registry.get('web_search')!;
    let ordinal = 0;
    const { runtime, session } = fixture(async (input, execute) => {
      expect(input.tools.map((tool) => tool.id)).toEqual(['web_search', 'web_fetch']);
      expect(input.modelRef).toEqual(modelRef);
      const forbidden = await execute({
        toolName: 'write_file',
        args: {},
        sourceMessageId: 'm',
        callId: 'write',
        callIndex: 0,
      });
      expect(forbidden.isError).toBe(true);
      expect(budget.used.web_search).toBe(ordinal);
      const perRunCalls = Math.floor(PARALLEL_LIMITS.fast.searches / 2) + 2;
      for (let i = 0; i < perRunCalls; i++) {
        const result = await execute({
          toolName: 'web_search',
          args: { query: `Q-${ordinal}` },
          sourceMessageId: `m-${ordinal}`,
          callId: `search-${ordinal++}`,
          callIndex: 0,
        });
        if (ordinal > PARALLEL_LIMITS.fast.searches) {
          expect(result.output).toContain('budget exhausted');
        }
      }
      assistant(input, 'final');
      return { status: 'completed', content: 'final', nativeConversationId: 'native' };
    });
    for (let n = 0; n < 2; n++)
      await runtime.runAgentWithExplicitSystem(
        session.id,
        'search-boost-searcher-agent',
        { brief: 'Q' },
        {
          allowedTools: ['web_search', 'web_fetch'],
          researchTools: { beforeExecute: budget.beforeExecute, onResult: () => {} },
        },
      );
    expect(remote).toHaveBeenCalledTimes(PARALLEL_LIMITS.fast.searches);
    expect(budget.used.web_search).toBe(PARALLEL_LIMITS.fast.searches);
    expect(registry.get('web_search')).toBe(original);
  });

  it('recomputes live ancestor permission before actual tools and preserves parent cancellation', async () => {
    const remote = vi.fn();
    setExecuteToolFn(remote);
    const { runtime, session } = fixture(async (input, execute) => {
      session.status = 'aborted';
      const denied = await execute({
        toolName: 'web_search',
        args: { query: 'Q' },
        sourceMessageId: 'm',
        callId: 'c',
        callIndex: 0,
      });
      expect(denied.isError).toBe(true);
      expect(denied.output).toContain('blocked');
      await expect(input.resolveTools?.()).rejects.toThrow('ancestor');
      return { status: 'aborted' };
    });
    await expect(
      runtime.runAgentWithExplicitSystem(
        session.id,
        'search-boost-searcher-agent',
        { brief: 'Q' },
        { allowedTools: ['web_search', 'web_fetch'] },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(remote).not.toHaveBeenCalled();
  });

  it.each([
    ['max-rounds', 'unanswered: faulted: turn-round-budget-exceeded:maxRounds=6'],
    ['max-rounds', 'cli-native-visible-round-limit-exceeded'],
    ['tool-error-limit', 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds'],
  ])(
    'preserves actual %s refusal as stopped with final partial text and one callback (%s)',
    async (reason, error) => {
      const callback = vi.fn();
      const { runtime, session } = fixture(async (input) => {
        assistant(input, 'intermediate', 1);
        assistant(input, 'last partial', 2);
        return { status: 'error', error };
      });
      const result = await runtime.runAgentWithExplicitSystem(
        session.id,
        'search-boost-searcher-agent',
        { brief: 'Q' },
        { allowedTools: [], maxRounds: 6, onTerminal: callback },
      );
      expect(callback).toHaveBeenCalledTimes(1);
      expect(result.terminal).toMatchObject({
        status: 'stopped',
        reason,
        committedRounds: 2,
        error,
        content: 'last partial',
      });
      expect(result.content).toBe('last partial');
      expect(JSON.stringify(result)).not.toContain('private reasoning');
    },
  );

  it('uses final host content and provider output-limit on replay with no new events, never concatenates intermediate messages', async () => {
    const { runtime, session } = fixture(async (input) => {
      if (input.role === 'researcher-agent') {
        assistant(input, 'intermediate');
        assistant(input, 'other', 2);
      }
      return {
        status: 'completed',
        content: 'exact final host answer',
        nativeConversationId: 'native',
        stopReason: 'length',
        committedRounds: 6,
      };
    });
    const callback = vi.fn();
    const result = await runtime.runAgentWithExplicitSystem(
      session.id,
      'researcher-agent',
      { brief: 'Q' },
      { maxRounds: 6, onTerminal: callback },
    );
    expect(result.content).toBe('exact final host answer');
    const replay = await runtime.runAgentWithExplicitSystem(
      session.id,
      'search-boost-searcher-agent',
      { brief: 'Q' },
      { maxRounds: 6, onTerminal: callback },
    );
    expect(replay.terminal).toMatchObject({
      status: 'stopped',
      reason: 'output-limit',
      providerStopReason: 'length',
      committedRounds: 6,
      content: 'exact final host answer',
    });
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it('natural completion exactly at N is complete, old callers omit maxRounds (unbounded), errors/abort still throw once', async () => {
    const callback = vi.fn();
    const { runtime, session } = fixture(async (input) => {
      if (input.taskPrompt.includes('fail')) {
        assistant(input, 'partial');
        return { status: 'error', error: 'real failure' };
      }
      if (input.taskPrompt.includes('abort')) {
        assistant(input, 'observed partial');
        return { status: 'aborted' };
      }
      expect(input.maxRounds).toBeUndefined();
      return {
        status: 'completed',
        content: 'done',
        nativeConversationId: 'native',
        committedRounds: 30,
        stopReason: 'stop',
      };
    });
    expect(
      (
        await runtime.runAgentWithExplicitSystem(
          session.id,
          'researcher-agent',
          { brief: 'Q' },
          { onTerminal: callback },
        )
      ).terminal,
    ).toMatchObject({ status: 'completed', committedRounds: 30 });
    await expect(
      runtime.runAgentWithExplicitSystem(
        session.id,
        'researcher-agent',
        { brief: 'fail' },
        { onTerminal: callback },
      ),
    ).rejects.toThrow('real failure');
    await expect(
      runtime.runAgentWithExplicitSystem(
        session.id,
        'researcher-agent',
        { brief: 'abort' },
        { onTerminal: callback },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(callback).toHaveBeenCalledTimes(3);
    expect(callback.mock.calls.map((call) => (call[0] as ExplicitChildTerminal).status)).toEqual([
      'completed',
      'error',
      'aborted',
    ]);
    expect(callback.mock.calls[2][0]).toMatchObject({ content: 'observed partial' });
  });

  it('bounds a noncooperative native child on abort, requests exact native cancellation and evicts the child without late revival', async () => {
    let entered!: (input: PiNativeChildInput) => void;
    const started = new Promise<PiNativeChildInput>((resolve) => {
      entered = resolve;
    });
    const callback = vi.fn();
    const { runtime, session, nativeDialogue } = fixture(async (input) => {
      assistant(input, 'observed partial');
      entered(input);
      return new Promise<never>(() => {});
    });
    const cancel = vi
      .spyOn(nativeDialogue, 'cancelNativeRun')
      .mockResolvedValue({ cancelledConversations: [] });
    const controller = new AbortController();
    const pending = runtime.runAgentWithExplicitSystem(
      session.id,
      'search-boost-searcher-agent',
      { brief: 'Q' },
      { allowedTools: [], abort: controller.signal, onTerminal: callback },
    );
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    const input = await started;
    expect(input.childSessionId).not.toBe(session.id);
    expect(runtime.getSession(input.childSessionId)).toBeDefined();
    controller.abort();
    await rejected;
    await vi.waitFor(() =>
      expect(cancel).toHaveBeenCalledExactlyOnceWith({
        projectPath,
        sessionId: input.childSessionId,
        reason: 'explicit child cancelled',
      }),
    );
    expect(runtime.getSession(input.childSessionId)).toBeUndefined();
    expect(callback).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'aborted', content: 'observed partial' }),
      expect.objectContaining({ childSessionId: input.childSessionId }),
    );
    assistant(input, 'late answer', 2);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(runtime.getSession(input.childSessionId)).toBeUndefined();
  });

  it.each([0, -1, 1.5, Infinity, NaN])(
    'rejects invalid maxRounds %s before creating a child and emits one error receipt',
    async (maxRounds) => {
      const callback = vi.fn();
      const { runtime, session, nativeDialogue } = fixture(vi.fn());
      await expect(
        runtime.runAgentWithExplicitSystem(
          session.id,
          'researcher-agent',
          {},
          { maxRounds, onTerminal: callback },
        ),
      ).rejects.toThrow('positive finite integer');
      expect(nativeDialogue.runNativeChild).not.toHaveBeenCalled();
      expect(session.children).toEqual([]);
      expect(callback).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves completed child result even when shared AbortSignal fires right after child resolves (BUG-P1-40)', async () => {
    const callback = vi.fn<(t: ExplicitChildTerminal) => void>();
    const controller = new AbortController();
    let resolveChild!: (value: PiNativeChildResult) => void;
    const { runtime, session } = fixture((input) => {
      assistant(input, 'completed seat opinion');
      return new Promise<PiNativeChildResult>((resolve) => {
        resolveChild = resolve;
      });
    });

    const runPromise = runtime.runAgentWithExplicitSystem(
      session.id,
      'search-boost-summarizer-agent',
      { brief: 'seat opinion' },
      { allowedTools: [], maxRounds: 1, abort: controller.signal, onTerminal: callback },
    );
    await vi.waitFor(() => expect(resolveChild).toBeDefined());
    // Resolve child as completed; schedule sibling abort after pending.then settles childResult
    // so executeNativeChildLane hits line 152 with status === 'completed' AND abort.aborted === true.
    resolveChild({
      status: 'completed',
      content: 'completed seat opinion',
      nativeConversationId: 'native-completed-sibling-abort',
      stopReason: 'stop',
      committedRounds: 1,
    });
    queueMicrotask(() => {
      controller.abort(new DOMException('sibling timeout', 'AbortError'));
    });

    const result = await runPromise;
    expect(result.content).toBe('completed seat opinion');
    expect(result.terminal).toMatchObject({ status: 'completed', committedRounds: 1 });
    expect(callback).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'completed', content: 'completed seat opinion' }),
      expect.anything(),
    );
  });
});
