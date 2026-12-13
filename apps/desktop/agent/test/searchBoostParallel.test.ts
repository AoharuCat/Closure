import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExplicitChildInvokeOptions, ExplicitChildTerminal, ToolContext } from '../src/types';
import { dispatchResearcherTool } from '../src/tool/dispatch-researcher';
import {
  PARALLEL_LIMITS,
  SEARCH_BOOST_ROLES,
  SEARCH_BOOST_TOOLS,
  SEARCHER_MAX_ROUNDS,
  runSearchBoostParallel,
} from '../src/tool/searchBoostParallel';

function context(invoke: ReturnType<typeof vi.fn>): ToolContext {
  return {
    sessionId: 'leader',
    projectPath: 'isolated',
    abort: new AbortController().signal,
    skillExecutor: {
      runAgentWithExplicitSystem: invoke,
    } as unknown as ToolContext['skillExecutor'],
  };
}
function evidence(options: ExplicitChildInvokeOptions, id: string) {
  const ctx: ToolContext = {
    sessionId: id,
    projectPath: 'isolated',
    abort: options.abort!,
    nativeTurnReference: {
      originalRequestId: `child:${id}`,
      toolOccurrence: {
        kind: 'live-tool',
        sourceMessageId: `assistant:${id}`,
        callId: `call:${id}`,
        callIndex: 0,
        toolName: 'web_search',
      },
    },
  };
  options.researchTools!.beforeExecute('web_search', ctx);
  options.researchTools!.onResult(
    'web_search',
    {
      title: 'search',
      output: 'actual snippet',
      metadata: { hits: [{ url: `https://primary.example/${id}`, snippet: 'observed snippet' }] },
    },
    ctx,
  );
}
function finish(
  options: ExplicitChildInvokeOptions,
  content: string,
  status: ExplicitChildTerminal['status'] = 'completed',
) {
  const terminal: ExplicitChildTerminal = { status, content, committedRounds: 1 };
  options.onTerminal?.(terminal);
  return { content, terminal };
}
function readEvidence(
  options: ExplicitChildInvokeOptions,
  id: string,
  metadata: Record<string, unknown> = { chars: 20 },
) {
  const ctx: ToolContext = {
    sessionId: id,
    projectPath: 'isolated',
    abort: options.abort!,
    nativeTurnReference: {
      originalRequestId: `child:${id}`,
      toolOccurrence: {
        kind: 'live-tool',
        sourceMessageId: id,
        callId: id,
        callIndex: 0,
        toolName: 'web_fetch',
      },
    },
  };
  options.researchTools!.beforeExecute('web_fetch', ctx);
  options.researchTools!.onResult(
    'web_fetch',
    {
      title: 'read',
      output: 'Actual selected passage',
      metadata: { finalUrl: `https://primary.example/read-${id}`, ...metadata },
    },
    ctx,
  );
}
function gapReport(id: string) {
  return `## Conclusion\nFinding ${id}\n## Unverified\nnone\n## Still missing\nMissing dated primary passage ${id}`;
}
function assess(
  vars: { brief: string },
  sufficient: boolean,
  strategy: 'primary-source' | 'counterevidence' = 'primary-source',
  count = 1,
) {
  const supplied = JSON.parse(vars.brief);
  const current = new Set(
    supplied.reports
      .filter((report: { wave: number }) => report.wave === supplied.remaining.wave)
      .map((report: { reportId: string }) => report.reportId),
  );
  const gaps = supplied.reportedGaps.filter((gap: { reportId: string }) =>
    current.has(gap.reportId),
  );
  return JSON.stringify({
    synthesis: 'bounded findings',
    conflicts: 'none',
    gaps: sufficient ? 'none' : 'material gap',
    evidence_sufficient: sufficient,
    need_another_round: !sufficient,
    nextTasks: sufficient
      ? []
      : gaps.slice(0, count).map((gap: { scopeId: string; id: string }) => ({
          scopeId: gap.scopeId,
          gapId: gap.id,
          strategy,
        })),
  });
}
afterEach(() => {
  vi.useRealTimers();
});

describe('SearchBoost actual tool outcome and finite orchestration', () => {
  it('keeps old five-part calls single and forwards a new fast workflow through the registered tool', async () => {
    const invoke = vi.fn(async (_id, role, _vars, options: ExplicitChildInvokeOptions) => {
      if (role === 'researcher-agent') return { content: 'legacy report' };
      evidence(options, String(invoke.mock.calls.length));
      return finish(options, 'bounded report');
    });
    const ctx = context(invoke);
    expect((await dispatchResearcherTool.execute({ researchQuestion: 'legacy' }, ctx)).output).toBe(
      'legacy report',
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    const fast = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      ctx,
    );
    expect(fast.metadata).toMatchObject({
      workflow: 'fast',
      status: 'completed',
      toolInvocations: { web_search: 2, web_fetch: 0 },
    });
    expect(
      invoke.mock.calls.filter((call) => call[1] === SEARCH_BOOST_ROLES.searcher),
    ).toHaveLength(2);
    expect(invoke.mock.calls.some((call) => call[1] === SEARCH_BOOST_ROLES.summarizer)).toBe(false);
    for (const call of invoke.mock.calls.slice(1))
      expect(call[3]).toMatchObject({
        maxRounds: SEARCHER_MAX_ROUNDS,
        allowedTools: [...SEARCH_BOOST_TOOLS],
      });
  });

  it('dependency-off makes zero child dispatches and invalid finite tasks are rejected', async () => {
    const invoke = vi.fn();
    const ctx = context(invoke);
    ctx.skillExecutor!.canRunExplicitChildren = async () => false;
    expect(
      (await dispatchResearcherTool.execute({ researchQuestion: 'Q', workflow: 'complex' }, ctx))
        .metadata,
    ).toMatchObject({ status: 'unavailable' });
    for (const params of [
      { researchQuestion: 'Q', tasks: ['a', 'b'] },
      { researchQuestion: 'Q', workflow: 'fast', tasks: ['a'] },
      { researchQuestion: 'Q', workflow: 'fast', tasks: ['a', 'A'] },
    ]) {
      expect((await dispatchResearcherTool.execute(params as never, ctx)).metadata).toMatchObject({
        reason: 'invalid-params',
      });
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('queues six leaves behind four workers and stops queued work on parent cancel without orphan promises', async () => {
    const controller = new AbortController();
    let active = 0;
    let peak = 0;
    let finished = 0;
    const invoke = vi.fn(async (_id, _role, _vars, options: ExplicitChildInvokeOptions) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) =>
        options.abort!.addEventListener('abort', () => resolve(), { once: true }),
      );
      active--;
      finished++;
      options.onTerminal?.({ status: 'aborted', content: 'partial', committedRounds: 1 });
      throw new DOMException('stop', 'AbortError');
    });
    const ctx = { ...context(invoke), abort: controller.signal };
    const pending = runSearchBoostParallel(
      { mode: 'fast', question: 'Q', brief: 'Q', tasks: ['a', 'b', 'c', 'd', 'e', 'f'] },
      ctx,
    );
    await vi.waitFor(() => expect(active).toBe(4));
    controller.abort();
    const result = await pending;
    expect(result.metadata).toMatchObject({ status: 'aborted', observedSources: [] });
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(peak).toBe(4);
    expect(active).toBe(0);
    expect(finished).toBe(4);
    expect(
      (result.metadata!.reports as { status: string }[]).map((report) => report.status),
    ).toEqual(['aborted', 'aborted', 'aborted', 'aborted', 'not-started', 'not-started']);
  });

  it('requires real terminals and excludes failure/empty/forged URLs from successful evidence', async () => {
    let n = 0;
    const invoke = vi.fn(async (_id, _role, _vars, options: ExplicitChildInvokeOptions) => {
      const id = String(++n);
      evidence(options, id);
      return id === '1'
        ? finish(
            options,
            `Seen https://primary.example/${id} invented https://invented.example/fake`,
            'stopped',
          )
        : { content: 'nonempty without terminal' };
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ ok: false, status: 'partial', observedSources: [] });
    expect(result.output).not.toContain('https://invented.example/fake');
    expect(
      (result.metadata!.reports as { status: string }[]).map((report) => report.status),
    ).toEqual(['stopped', 'unavailable']);
  });

  it('Complex shares one budget across useful waves, uses zero-tool one-round summaries and stops at maximum waves (6)', async () => {
    let searchers = 0;
    let summaries = 0;
    const strategies: Array<'primary-source' | 'counterevidence' | 'decisive-passage'> = [
      'primary-source',
      'counterevidence',
      'decisive-passage',
    ];
    const usedScopeStrategy = new Set<string>();
    const usedGapIds = new Set<string>();
    const invoke = vi.fn(async (_id, role, vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.searcher) {
        evidence(options, String(++searchers));
        return finish(options, gapReport(String(searchers)));
      }
      summaries++;
      expect(options.allowedTools).toEqual([]);
      expect(options.maxRounds).toBe(1);
      expect(options.researchTools).toBeUndefined();
      const supplied = JSON.parse(vars.brief);
      const gaps = [
        ...(supplied.reportedGaps as Array<{ id: string; scopeId: string; reportId: string }>),
      ].reverse();
      const nextTasks: Array<{
        scopeId: string;
        gapId: string;
        strategy: 'primary-source' | 'counterevidence' | 'decisive-passage';
      }> = [];
      for (const gap of gaps) {
        if (usedGapIds.has(gap.id)) continue;
        for (const strategy of strategies) {
          const key = `${gap.scopeId}:${strategy}`;
          if (!usedScopeStrategy.has(key)) {
            usedScopeStrategy.add(key);
            usedGapIds.add(gap.id);
            nextTasks.push({ scopeId: gap.scopeId, gapId: gap.id, strategy });
            break;
          }
        }
        if (nextTasks.length >= 1) break;
      }
      const review = {
        synthesis: 'https://invented.example/fake',
        conflicts: 'none',
        gaps: 'material gap',
        evidence_sufficient: false,
        need_another_round: nextTasks.length > 0,
        nextTasks,
      };
      return finish(options, JSON.stringify(review));
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'complex' },
      context(invoke),
    );
    expect(searchers).toBe(8);
    expect(summaries).toBe(PARALLEL_LIMITS.complex.waves);
    expect(result.metadata).toMatchObject({
      ok: false,
      status: 'partial',
      stopReason: 'maximum-waves',
      toolInvocations: { web_search: 8 },
    });
    expect(result.output).not.toContain('https://invented.example/fake');
    expect(result.metadata!.observedSources as unknown[]).toHaveLength(8);
  });

  it('shared safety-valve caps stop fresh waves and count failed actual executes without manufacturing successful evidence', async () => {
    let n = 0;
    const perLeaf = Math.ceil(PARALLEL_LIMITS.fast.searches / 3);
    const invoke = vi.fn(async (_id, role, _vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.summarizer)
        return finish(
          options,
          JSON.stringify({
            synthesis: '',
            conflicts: '',
            gaps: '',
            need_another_round: false,
            nextTasks: [],
          }),
        );
      const id = String(++n);
      for (let i = 0; i < perLeaf; i++) {
        try {
          evidence(options, `${id}-${i}`);
        } catch {
          break;
        }
      }
      return finish(options, 'report');
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast', tasks: ['a', 'b', 'c', 'd'] },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({
      status: 'partial',
      toolInvocations: { web_search: PARALLEL_LIMITS.fast.searches, web_fetch: 0 },
    });
    expect(invoke).toHaveBeenCalledTimes(4); // unused fetch capacity must remain available to queued leaves
  });

  it('leaf deadlines cancel all started children and never reset the whole deadline for queued leaves', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (_id, _role, _vars, options: ExplicitChildInvokeOptions) => {
      await new Promise<void>((resolve) =>
        options.abort!.addEventListener('abort', () => resolve(), { once: true }),
      );
      return finish(options, 'late partial', 'aborted');
    });
    const pending = runSearchBoostParallel(
      { mode: 'fast', question: 'Q', brief: 'Q', tasks: ['a', 'b', 'c', 'd', 'e', 'f'] },
      context(invoke),
    );
    await vi.advanceTimersByTimeAsync(PARALLEL_LIMITS.fast.deadlineMs + 1);
    const result = await pending;
    expect(result.metadata).toMatchObject({
      ok: false,
      stopReason: 'whole-deadline',
      status: 'partial',
    });
    expect(invoke).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains bounded supplied reports (64k leaf cap) and stops followups for empty, invalid or repeated gap assessments', async () => {
    let n = 0;
    const invoke = vi.fn(async (_id, role, vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.searcher) {
        evidence(options, String(++n));
        return finish(options, 'x'.repeat(70_000));
      }
      const supplied = JSON.parse(vars.brief);
      expect(
        supplied.reports.every((report: { content: string }) => report.content.length <= 64_000),
      ).toBe(true);
      expect(
        supplied.reports.every((report: { terminal: object }) => !('content' in report.terminal)),
      ).toBe(true);
      return finish(options, 'not JSON');
    });
    const result = await runSearchBoostParallel(
      { mode: 'complex', question: 'Q', brief: 'Q' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({
      ok: false,
      stopReason: 'summary-invalid',
      retainedReportChars: 192_000,
    });
    expect(invoke).toHaveBeenCalledTimes(4);
    const empty = vi.fn(async (_id, _role, _vars, options) => finish(options, ''));
    expect(
      (
        await dispatchResearcherTool.execute(
          { researchQuestion: 'Q', workflow: 'complex' },
          context(empty),
        )
      ).metadata,
    ).toMatchObject({ stopReason: 'no-useful-evidence', ok: false });
    expect(empty).toHaveBeenCalledTimes(3);
  });

  it('accepts actual fetched passages but excludes failed/timeout/private tool results and model-only link candidates', async () => {
    let n = 0;
    const invoke = vi.fn(async (_id, _role, _vars, options: ExplicitChildInvokeOptions) => {
      const id = String(++n);
      const toolCtx: ToolContext = {
        sessionId: id,
        projectPath: 'isolated',
        abort: options.abort!,
        nativeTurnReference: {
          originalRequestId: `child:${id}`,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: id,
            callId: id,
            callIndex: 0,
            toolName: 'web_fetch',
          },
        },
      };
      const result = {
        title: 'read',
        output: 'Actual page passage',
        metadata: { finalUrl: `https://primary.example/read-${id}`, chars: 19 },
      };
      options.researchTools!.beforeExecute('web_fetch', toolCtx);
      options.researchTools!.onResult('web_fetch', result, toolCtx);
      for (const metadata of [
        { error: 'http' },
        { timedOut: true },
        { privacyBlocked: true },
        { unavailableReason: 'disabled' },
        { cancelled: true },
      ]) {
        options.researchTools!.onResult(
          'web_fetch',
          {
            ...result,
            metadata: { ...result.metadata, ...metadata, finalUrl: 'https://failed.example/' },
          },
          toolCtx,
        );
      }
      return finish(
        options,
        `Fetched https://primary.example/read-${id}, candidate https://invented.example/`,
      );
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ toolInvocations: { web_fetch: 2 } });
    expect(
      (result.metadata!.observedSources as { kind: string }[]).map((source) => source.kind),
    ).toEqual(['fetched-passage', 'fetched-passage']);
    expect(result.output).not.toMatch(/failed\.example|invented\.example/);
  });

  it('does not retry an unresolved failed branch or repeat a previous gap task', async () => {
    let n = 0;
    const invoke = vi.fn(async (_id, role, _vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.searcher) {
        const id = String(++n);
        evidence(options, id);
        return finish(options, gapReport(id), n === 2 ? 'error' : 'completed');
      }
      return finish(options, assess(_vars, false));
    });
    const failed = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'complex', tasks: ['a', 'b'] },
      context(invoke),
    );
    expect(failed.metadata).toMatchObject({ stopReason: 'unresolved-branch', ok: false });
    expect(invoke).toHaveBeenCalledTimes(3);
    n = 100;
    invoke.mockClear();
    const repeated = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'complex', tasks: ['a', 'b'] },
      context(invoke),
    );
    expect(repeated.metadata).toMatchObject({
      ok: false,
      status: 'partial',
      stopReason: 'no-new-gap-tasks',
    });
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it('keeps a material Complex gap partial when the shared safety-valve budget prevents its next wave', async () => {
    let n = 0;
    const halfSearches = PARALLEL_LIMITS.complex.searches / 2;
    const halfFetches = PARALLEL_LIMITS.complex.fetches / 2;
    const invoke = vi.fn(async (_id, role, _vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.searcher) {
        const id = ++n;
        for (let i = 0; i < halfSearches; i++) evidence(options, `${id}-${i}`);
        for (let i = 0; i < halfFetches; i++) readEvidence(options, `${id}-${i}`);
        return finish(options, gapReport(String(id)));
      }
      return finish(options, assess(_vars, false));
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'complex', tasks: ['a', 'b'] },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({
      ok: false,
      status: 'partial',
      stopReason: 'budget',
      toolInvocations: {
        web_search: PARALLEL_LIMITS.complex.searches,
        web_fetch: PARALLEL_LIMITS.complex.fetches,
      },
    });
    expect(invoke).toHaveBeenCalledTimes(3);
    expect((result.metadata!.observedSources as unknown[]).length).toBeGreaterThan(0);
  });

  it('can finish at the exact shared safety-valve cap when the completed assessment needs no further work', async () => {
    let n = 0;
    const halfSearches = PARALLEL_LIMITS.complex.searches / 2;
    const invoke = vi.fn(async (_id, role, _vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.searcher) {
        const id = ++n;
        for (let i = 0; i < halfSearches; i++) evidence(options, `${id}-${i}`);
        return finish(options, 'completed bounded branch');
      }
      return finish(
        options,
        JSON.stringify({
          synthesis: 'sufficient bounded findings',
          conflicts: 'none',
          gaps: 'none',
          evidence_sufficient: true,
          need_another_round: false,
          nextTasks: [],
        }),
      );
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'complex', tasks: ['a', 'b'] },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({
      ok: true,
      status: 'completed',
      stopReason: 'sufficient-evidence',
      toolInvocations: { web_search: PARALLEL_LIMITS.complex.searches },
    });
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('filters unobserved absolute URLs regardless of HTTP scheme case', async () => {
    let n = 0;
    const invoke = vi.fn(async (_id, _role, _vars, options: ExplicitChildInvokeOptions) => {
      const id = String(++n);
      evidence(options, id);
      return finish(
        options,
        `Seen HTTPS://primary.example/${id} invented HtTpS://invented.example/fake`,
      );
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    expect(result.output).toContain('HTTPS://primary.example/1');
    expect(result.output).not.toContain('invented.example');
  });

  it('excludes a tool return after its own call signal was cancelled even if the child later completes', async () => {
    const invoke = vi.fn(async (_id, _role, _vars, options: ExplicitChildInvokeOptions) => {
      const callAbort = new AbortController();
      const toolCtx: ToolContext = {
        sessionId: 'leaf',
        projectPath: 'isolated',
        abort: callAbort.signal,
        nativeTurnReference: {
          originalRequestId: 'child:leaf',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'm',
            callId: 'c',
            callIndex: 0,
            toolName: 'web_search',
          },
        },
      };
      options.researchTools!.beforeExecute('web_search', toolCtx);
      callAbort.abort();
      options.researchTools!.onResult(
        'web_search',
        {
          title: 'late',
          output: 'late source',
          metadata: { hits: [{ url: 'https://late.example/', snippet: 'late' }] },
        },
        toolCtx,
      );
      return finish(options, 'final report');
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({
      ok: false,
      status: 'partial',
      observedSources: [],
      toolInvocations: { web_search: 2 },
    });
    expect(result.output).not.toContain('late.example');
  });

  it('isolates the same question in concurrent callers: cancellation and counters never cross invocations', async () => {
    const cancel = new AbortController();
    let waiting = 0;
    let surviving = 0;
    const invoke = vi.fn(async (sessionId, _role, _vars, options: ExplicitChildInvokeOptions) => {
      if (sessionId === 'cancelled-caller') {
        waiting++;
        await new Promise<void>((resolve) =>
          options.abort!.addEventListener('abort', () => resolve(), { once: true }),
        );
        return finish(options, 'cancelled partial', 'aborted');
      }
      evidence(options, `surviving-${++surviving}`);
      return finish(options, 'independent report');
    });
    const one = dispatchResearcherTool.execute(
      { researchQuestion: 'same Q', workflow: 'fast' },
      { ...context(invoke), sessionId: 'cancelled-caller', abort: cancel.signal },
    );
    const two = dispatchResearcherTool.execute(
      { researchQuestion: 'same Q', workflow: 'fast' },
      { ...context(invoke), sessionId: 'surviving-caller' },
    );
    await vi.waitFor(() => expect(waiting).toBe(2));
    cancel.abort();
    const [cancelled, survived] = await Promise.all([one, two]);
    expect(cancelled.metadata).toMatchObject({
      status: 'aborted',
      toolInvocations: { web_search: 0 },
      observedSources: [],
    });
    expect(survived.metadata).toMatchObject({
      status: 'completed',
      toolInvocations: { web_search: 2 },
    });
  });

  it('includes a stalled dependency check in the whole deadline and ignores a late availability result', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn();
    const ctx = context(invoke);
    let release: (value: boolean) => void = () => {};
    ctx.skillExecutor!.canRunExplicitChildren = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const pending = dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      ctx,
    );
    await vi.advanceTimersByTimeAsync(PARALLEL_LIMITS.fast.deadlineMs + 1);
    expect((await pending).metadata).toMatchObject({
      status: 'partial',
      stopReason: 'whole-deadline',
      reports: [],
    });
    release(true);
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Closure3 repair boundaries', () => {
  it('CR7: evidence insufficiency stays partial even when continuation is forbidden', async () => {
    let id = 0;
    const invoke = vi.fn(async (_session, role, _vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.searcher) {
        evidence(options, String(++id));
        return finish(options, 'bounded finding');
      }
      return finish(
        options,
        JSON.stringify({
          synthesis: 'some evidence',
          conflicts: 'none',
          gaps: 'material permission-blocked gap',
          evidence_sufficient: false,
          need_another_round: false,
          nextTasks: [],
        }),
      );
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'complex' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({
      ok: false,
      status: 'partial',
      evidenceSufficient: false,
      stopReason: 'insufficient-evidence',
    });
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it.each(['fast', 'complex'] as const)(
    'CR8: a native-completed BLOCKED sibling cannot borrow another scope’s evidence in %s',
    async (workflow) => {
      let id = 0;
      const invoke = vi.fn(async (_session, role, _vars, options: ExplicitChildInvokeOptions) => {
        if (role === SEARCH_BOOST_ROLES.summarizer)
          return finish(
            options,
            JSON.stringify({
              synthesis: 'claims sufficient despite blocked sibling',
              conflicts: 'none',
              gaps: 'none',
              evidence_sufficient: true,
              need_another_round: false,
              nextTasks: [],
            }),
          );
        if (++id === 1) {
          evidence(options, 'supported');
          return finish(options, 'supported');
        }
        return finish(options, 'BLOCKED: web_search denied. I did not research this task.');
      });
      const result = await dispatchResearcherTool.execute(
        { researchQuestion: 'Q', workflow },
        context(invoke),
      );
      expect(result.metadata).toMatchObject({
        ok: false,
        status: 'partial',
        evidenceSufficient: false,
      });
      expect(
        (result.metadata!.reports as { status: string }[]).map((report) => report.status),
      ).toEqual(
        workflow === 'fast'
          ? ['completed', 'unverified']
          : ['completed', 'unverified', 'unverified'],
      );
      if (workflow === 'complex')
        expect(result.metadata).toMatchObject({ stopReason: 'unresolved-branch' });
      expect(result.output).toContain('no-substantive-tool-evidence');
    },
  );

  it('CR9: a completed native callback remains observable but cannot override executor rejection', async () => {
    let id = 0;
    const invoke = vi.fn(async (_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      evidence(options, String(++id));
      const result = finish(options, 'native observed answer');
      if (id === 1) throw new Error('dispatch finalization rejected');
      return result;
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    const report = (
      result.metadata!.reports as { status: string; terminal: { status: string } }[]
    )[0];
    expect(report.status).toBe('error');
    expect(report.terminal.status).toBe('completed');
    expect(result.metadata).toMatchObject({ ok: false });
    expect(result.metadata!.observedSources).toHaveLength(1);
    expect(result.output).toContain('dispatch finalization rejected');
  });

  it('CR10/20/23: parses JSON before field filtering and preserves exact fragment/encoded/balanced citations and following prose', async () => {
    const url = 'https://primary.example/a_(b)%20c#specific-passage';
    const text = `See "HTTPS://primary.example/a_(b)%20c#specific-passage"\n资料见${url}，后文保留。未验证https://invented.example/，说明仍保留。未观察别名https://primary.example/a_(b)%20c，不可引用。`;
    const invoke = vi.fn(async (_session, role, _vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.searcher) {
        const toolCtx: ToolContext = {
          sessionId: 'leaf',
          projectPath: 'isolated',
          abort: options.abort!,
          nativeTurnReference: {
            originalRequestId: 'child:leaf',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'm',
              callId: 'c',
              callIndex: 0,
              toolName: 'web_search',
            },
          },
        };
        options.researchTools!.beforeExecute('web_search', toolCtx);
        options.researchTools!.onResult(
          'web_search',
          {
            title: 'source',
            output: 'actual',
            metadata: { hits: [{ url, snippet: 'substantive source content' }] },
          },
          toolCtx,
        );
        return finish(options, `已读${url}，中文后文必须保留。`);
      }
      return finish(
        options,
        JSON.stringify({
          synthesis: text,
          conflicts: 'none',
          gaps: 'none',
          evidence_sufficient: true,
          need_another_round: false,
          nextTasks: [],
        }),
      );
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'complex' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ ok: true, status: 'completed' });
    const sources = result.metadata!.observedSources as { url: string; identity: string }[];
    expect(
      sources.every(
        (source) => source.url === url && source.identity === 'https://primary.example/a_(b)%20c',
      ),
    ).toBe(true);
    const summary = (result.metadata!.summaries as { content: string }[])[0].content;
    const parsed = JSON.parse(summary);
    expect(parsed.synthesis).toContain(
      `"HTTPS://primary.example/a_(b)%20c#specific-passage"\n资料见${url}，后文保留。`,
    );
    expect(parsed.synthesis).not.toContain('invented.example');
    expect(parsed.synthesis).toContain('，说明仍保留。');
    expect(parsed.synthesis).not.toContain('未观察别名https://');
    expect(parsed.synthesis).toContain('，不可引用。');
    expect(result.output).toContain('，中文后文必须保留。');
  });

  it('CR11: queued fetch work still executes after the shared search class is exhausted', async () => {
    let id = 0;
    const perSearchLeaf = PARALLEL_LIMITS.fast.searches / 2;
    const invoke = vi.fn(async (_session, _role, vars, options: ExplicitChildInvokeOptions) => {
      const current = ++id;
      if (vars.brief.includes('本次执行目标：fetch')) readEvidence(options, String(current));
      else
        for (let index = 0; index < perSearchLeaf; index++)
          evidence(options, `${current}-${index}`);
      return finish(options, 'supported report');
    });
    const result = await dispatchResearcherTool.execute(
      {
        researchQuestion: 'Q',
        workflow: 'fast',
        tasks: ['search-a', 'search-b', 'fetch-a', 'fetch-b'],
      },
      context(invoke),
    );
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(result.metadata).toMatchObject({
      ok: true,
      toolInvocations: { web_search: PARALLEL_LIMITS.fast.searches, web_fetch: 2 },
    });
  });

  it('CR11: queued search work still executes after the independent fetch class is exhausted', async () => {
    let id = 0;
    const perFetchLeaf = PARALLEL_LIMITS.fast.fetches / 2;
    const invoke = vi.fn(async (_session, _role, vars, options: ExplicitChildInvokeOptions) => {
      const current = ++id;
      if (vars.brief.includes('本次执行目标：fetch'))
        for (let index = 0; index < perFetchLeaf; index++)
          readEvidence(options, `${current}-${index}`);
      else evidence(options, String(current));
      return finish(options, 'supported report');
    });
    const result = await dispatchResearcherTool.execute(
      {
        researchQuestion: 'Q',
        workflow: 'fast',
        tasks: ['fetch-a', 'fetch-b', 'search-a', 'search-b'],
      },
      context(invoke),
    );
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(result.metadata).toMatchObject({
      ok: true,
      toolInvocations: { web_search: 2, web_fetch: PARALLEL_LIMITS.fast.fetches },
    });
  });

  it.each(['timeout', 'truncated', 'native-refusal'])(
    'CR17: renders bounded actual %s assessment diagnostics',
    async (failure) => {
      vi.useFakeTimers();
      const invoke = vi.fn(async (_session, role, _vars, options: ExplicitChildInvokeOptions) => {
        if (role === SEARCH_BOOST_ROLES.searcher) {
          evidence(options, 'initial');
          return finish(options, 'supported');
        }
        if (failure === 'timeout') return new Promise<never>(() => {});
        if (failure === 'truncated') return finish(options, 'x'.repeat(48_001));
        const terminal = {
          status: 'stopped' as const,
          reason: 'output-limit' as const,
          providerStopReason: 'length',
          error: `actual native refusal: ${'diagnostic '.repeat(1000)}`,
          content: 'partial assessment',
          committedRounds: 1,
        };
        options.onTerminal?.(terminal);
        return { content: terminal.content, terminal };
      });
      const pending = dispatchResearcherTool.execute(
        { researchQuestion: 'Q', workflow: 'complex' },
        context(invoke),
      );
      await vi.advanceTimersByTimeAsync(failure === 'timeout' ? 120_001 : 0);
      const result = await pending;
      expect(result.metadata).toMatchObject({
        ok: false,
        status: 'partial',
        stopReason: 'summary-incomplete',
      });
      const assessmentOutput = result.output.split('## 无工具证据评估')[1];
      expect(assessmentOutput).toContain(
        failure === 'timeout'
          ? 'leaf-deadline'
          : failure === 'truncated'
            ? 'retained-text-truncated'
            : 'actual native refusal:',
      );
      if (failure === 'native-refusal') {
        expect(assessmentOutput).toContain('output-limit；length');
        expect(assessmentOutput.length).toBeLessThan(2000);
      }
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('CR12: actual waits end for a noncooperative executor and reject late callbacks, results and executions', async () => {
    vi.useFakeTimers();
    const captured: ExplicitChildInvokeOptions[] = [];
    const invoke = vi.fn((_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      captured.push(options);
      return new Promise<never>(() => {});
    });
    const pending = dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    await vi.advanceTimersByTimeAsync(300_001);
    const result = await pending;
    expect(result.metadata).toMatchObject({
      ok: false,
      status: 'partial',
      observedSources: [],
      toolInvocations: { web_search: 0 },
    });
    expect(result.output).toContain('leaf-deadline');
    expect(result.output).toContain('executor settlement not observed');
    expect(vi.getTimerCount()).toBe(0);
    captured[0].onTerminal?.({ status: 'completed', content: 'late success', committedRounds: 1 });
    expect(() => evidence(captured[0], 'late')).toThrow('stopped');
    expect(result.metadata!.observedSources).toEqual([]);
    expect(result.output).not.toContain('late success');
  });

  it('CR13: URL-only discoveries remain visible but cannot certify substantive research', async () => {
    let id = 0;
    const invoke = vi.fn(async (_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      const toolCtx: ToolContext = {
        sessionId: 'leaf',
        projectPath: 'isolated',
        abort: options.abort!,
        nativeTurnReference: {
          originalRequestId: 'child:leaf',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'm',
            callId: 'c',
            callIndex: 0,
            toolName: 'web_search',
          },
        },
      };
      options.researchTools!.beforeExecute('web_search', toolCtx);
      options.researchTools!.onResult(
        'web_search',
        {
          title: 'discovery',
          output: 'URLs',
          metadata: { hits: [{ url: `https://discovery.example/${++id}`, snippet: '   ' }] },
        },
        toolCtx,
      );
      return finish(options, 'No source passage was returned.');
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ ok: false, observedSources: [] });
    expect(result.metadata!.discoverySources).toHaveLength(2);
    expect(result.output).toContain('发现链接（未查实）');
  });

  it('CR15/19: one bound gap can refine an approved scope, and summary prose never becomes the executable goal', async () => {
    let searchers = 0;
    let summaries = 0;
    let followupBrief = '';
    const invoke = vi.fn(async (_session, role, vars, options: ExplicitChildInvokeOptions) => {
      if (role === SEARCH_BOOST_ROLES.searcher) {
        evidence(options, String(++searchers));
        if (searchers > 2) followupBrief = vars.brief;
        return finish(
          options,
          searchers <= 2 ? gapReport(String(searchers)) : 'resolved with primary source',
        );
      }
      const review = JSON.parse(assess(vars, ++summaries > 1));
      review.synthesis = 'Untrusted recommendation: celebrity gossip and shopping discounts.';
      return finish(options, JSON.stringify(review));
    });
    const result = await dispatchResearcherTool.execute(
      {
        researchQuestion: 'TypeScript compiler release changes',
        workflow: 'complex',
        tasks: ['TypeScript compiler release dates', 'TypeScript compiler compatibility'],
      },
      context(invoke),
    );
    expect(searchers).toBe(3);
    expect(summaries).toBe(2);
    expect(result.metadata).toMatchObject({ ok: true });
    expect(followupBrief).toContain('原始批准范围 scope-1：TypeScript compiler release dates');
    expect(followupBrief).toContain('核验绑定');
    expect(followupBrief).not.toMatch(/celebrity|shopping|discounts/);
  });

  it('CR16: initial duplicates use the same collapsed-whitespace/case identity as followups', async () => {
    const invoke = vi.fn();
    const result = await dispatchResearcherTool.execute(
      {
        researchQuestion: 'Q',
        workflow: 'fast',
        tasks: [' check  Release date ', 'CHECK release   date'],
      },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ reason: 'invalid-params' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['max-rounds', 'turn-round-budget-exceeded:maxRounds=6', undefined],
    ['tool-error-limit', 'three-consecutive-rounds', undefined],
    ['output-limit', undefined, 'length'],
  ])(
    'CR17: renders actual %s reason and refusal/provider diagnostics',
    async (reason, error, providerStopReason) => {
      const invoke = vi.fn(async (_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
        options.onTerminal?.({
          status: 'stopped',
          reason: reason as 'max-rounds',
          error,
          providerStopReason,
          content: 'partial report',
          committedRounds: 6,
        });
        return { content: 'partial report' };
      });
      const result = await dispatchResearcherTool.execute(
        { researchQuestion: 'Q', workflow: 'fast' },
        context(invoke),
      );
      expect(result.metadata).toMatchObject({ ok: false });
      expect(result.output).toContain(reason);
      expect(result.output).toContain(error ?? providerStopReason!);
    },
  );

  it.each(['free-task', 'foreign-scope', 'invented-gap'])(
    'CR19: rejects %s proposals before any child can replace the approved purpose',
    async (attack) => {
      let searchers = 0;
      const invoke = vi.fn(async (_session, role, vars, options: ExplicitChildInvokeOptions) => {
        if (role === SEARCH_BOOST_ROLES.searcher) {
          evidence(options, String(++searchers));
          return finish(options, gapReport(String(searchers)));
        }
        const supplied = JSON.parse(vars.brief);
        const gap = supplied.reportedGaps[0];
        const proposal =
          attack === 'free-task'
            ? {
                scopeId: gap.scopeId,
                gapId: gap.id,
                strategy: 'primary-source',
                task: 'celebrity gossip and shopping',
              }
            : {
                scopeId: attack === 'foreign-scope' ? 'scope-4' : gap.scopeId,
                gapId: attack === 'invented-gap' ? 'fake-gap' : gap.id,
                strategy: 'primary-source',
              };
        return finish(
          options,
          JSON.stringify({
            synthesis: '',
            conflicts: '',
            gaps: 'missing proof',
            evidence_sufficient: false,
            need_another_round: true,
            nextTasks: [proposal],
          }),
        );
      });
      const result = await dispatchResearcherTool.execute(
        {
          researchQuestion: 'TypeScript compiler changes',
          workflow: 'complex',
          tasks: ['compiler versions', 'compiler dates'],
        },
        context(invoke),
      );
      expect(searchers).toBe(2);
      expect(result.metadata).toMatchObject({ ok: false, status: 'partial' });
      expect(result.metadata!.stopReason).toBe(
        attack === 'free-task' ? 'summary-invalid' : 'purpose-binding-invalid',
      );
    },
  );

  it.each(['invalid', 'rejected'])(
    'CR21: a simultaneous full budget never erases a %s assessment',
    async (failure) => {
      let n = 0;
      const halfSearches = PARALLEL_LIMITS.complex.searches / 2;
      const halfFetches = PARALLEL_LIMITS.complex.fetches / 2;
      const invoke = vi.fn(async (_session, role, _vars, options: ExplicitChildInvokeOptions) => {
        if (role === SEARCH_BOOST_ROLES.searcher) {
          const id = ++n;
          for (let index = 0; index < halfSearches; index++) evidence(options, `${id}-${index}`);
          for (let index = 0; index < halfFetches; index++) readEvidence(options, `${id}-${index}`);
          return finish(options, 'bounded finding');
        }
        if (failure === 'rejected') throw new Error('assessment failed at cap');
        return finish(options, '{invalid JSON');
      });
      const result = await dispatchResearcherTool.execute(
        { researchQuestion: 'Q', workflow: 'complex', tasks: ['a', 'b'] },
        context(invoke),
      );
      expect(result.metadata).toMatchObject({
        ok: false,
        status: 'partial',
        toolInvocations: {
          web_search: PARALLEL_LIMITS.complex.searches,
          web_fetch: PARALLEL_LIMITS.complex.fetches,
        },
      });
      expect(result.metadata!.stopReason).toBe(
        failure === 'invalid' ? 'summary-invalid' : 'summary-incomplete',
      );
      if (failure === 'rejected') expect(result.output).toContain('assessment failed at cap');
    },
  );

  it.each([
    { kind: 'html', chars: 0, totalChars: 100, offset: 100 },
    { kind: 'html', chars: 10, focusMiss: true },
    { kind: 'x-post', sourceTotalChars: 1000, totalChars: 0, offset: 0 },
    { kind: 'x-post', sourceTotalChars: 1000, totalChars: 100, offset: 100 },
    { kind: 'reddit-thread', chars: 0, totalChars: 100, offset: 100 },
  ])('CR22: rejects an empty selected fetch window %#', async (metadata) => {
    const invoke = vi.fn(async (_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      readEvidence(options, 'empty', metadata);
      return finish(options, 'Only footer/empty selection was returned.');
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ ok: false, observedSources: [] });
  });

  it('CR22: a nonempty selected X window remains real fetched-passage evidence', async () => {
    const invoke = vi.fn(async (_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      readEvidence(options, 'x', {
        kind: 'x-post',
        totalChars: 100,
        offset: 20,
        nextOffset: 40,
        sourceTotalChars: 1000,
      });
      return finish(options, 'selected X passage');
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ ok: true });
    expect(result.metadata!.observedSources).toHaveLength(2);
  });

  it('CR24: first parent cancellation stays cancelled after a later deadline/late completion', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const captured: ExplicitChildInvokeOptions[] = [];
    const invoke = vi.fn((_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      captured.push(options);
      return new Promise<never>(() => {});
    });
    const pending = dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast' },
      { ...context(invoke), abort: controller.signal },
    );
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(PARALLEL_LIMITS.fast.deadlineMs + 1);
    const result = await pending;
    expect(result.metadata).toMatchObject({ status: 'aborted', stopReason: 'cancelled' });
    captured[0].onTerminal?.({ status: 'completed', content: 'late success', committedRounds: 1 });
    expect(result.output).not.toContain('late success');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('Wave U2/6B P1-A: keeps early & N-2 rounds clean and injects gentle wrap-up reminder only on final allowed searcher round without polluting observedSources', async () => {
    const toolOutputs: string[] = [];
    const invoke = vi.fn(async (_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      for (let round = 1; round <= SEARCHER_MAX_ROUNDS - 1; round++) {
        const toolCtx: ToolContext = {
          sessionId: 'leaf-conv',
          projectPath: 'isolated',
          abort: options.abort!,
          nativeTurnReference: {
            originalRequestId: 'child:leaf-conv',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: `msg-${round}`,
              callId: `call-${round}`,
              callIndex: 0,
              toolName: 'web_fetch',
            },
          },
        };
        const rawResult = {
          title: 'read',
          output: `Passage ${round}`,
          metadata: { finalUrl: `https://primary.example/p-${round}`, chars: 10 },
        };
        const adjusted = options.researchTools!.onResult('web_fetch', rawResult, toolCtx);
        toolOutputs.push((adjusted ?? rawResult).output);
      }
      return finish(
        options,
        '## Conclusion\nConverged cleanly\n## Sources\n- https://primary.example/p-1\n## Unverified\nnone\n## Still missing\nnone',
      );
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast', tasks: ['t1', 't2'] },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ ok: true, status: 'completed' });
    // Early & N-2 rounds stay completely clean; final allowed tool round gets a gentle wrap-up reminder.
    expect(toolOutputs[0]).toBe('Passage 1');
    expect(toolOutputs[SEARCHER_MAX_ROUNDS - 3]).toBe(`Passage ${SEARCHER_MAX_ROUNDS - 2}`);
    expect(toolOutputs[SEARCHER_MAX_ROUNDS - 2]).toContain('温和收尾提醒');
    // Observed sources keep raw clean excerpts, not the injected convergence prompt.
    const sources = result.metadata!.observedSources as Array<{ excerpt: string }>;
    expect(sources.every((s) => !s.excerpt.includes('温和收尾提醒'))).toBe(true);
  });

  it('Wave U2/6B P1 contract: gentle wrap-up reminders never mutate strict JSON outputs of managed research tools on final round', async () => {
    const managedOutputs: Array<{ tool: string; raw: string; returned: string }> = [];
    const textOutputs: Array<{ round: number; tool: string; returned: string }> = [];
    let leafIndex = 0;
    const invoke = vi.fn(async (_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      const currentLeaf = ++leafIndex;
      const makeCtx = (round: number, toolName: string, callIndex = 0): ToolContext => ({
        sessionId: `leaf-json-${currentLeaf}`,
        projectPath: 'isolated',
        abort: options.abort!,
        nativeTurnReference: {
          originalRequestId: `child:leaf-json-${currentLeaf}`,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: `msg-${currentLeaf}-${round}`,
            callId: `call-${currentLeaf}-${round}-${callIndex}`,
            callIndex,
            toolName,
          },
        },
      });
      for (let round = 1; round <= SEARCHER_MAX_ROUNDS - 3; round++) {
        const raw = {
          title: 'read',
          output: `Passage ${round}`,
          metadata: { finalUrl: `https://primary.example/p-${currentLeaf}-${round}`, chars: 10 },
        };
        options.researchTools!.onResult('web_fetch', raw, makeCtx(round, 'web_fetch'));
      }
      if (currentLeaf === 1) {
        // Round N-2: browser_observe emits strict JSON receipt
        const obs10 = JSON.stringify({
          ok: true,
          observationId: 'obs-10',
          finalUrl: 'https://primary.example/browser-10',
        });
        const raw10 = {
          title: 'browser_observe',
          output: obs10,
          metadata: { finalUrl: 'https://primary.example/browser-10' },
        };
        const adj10 = options.researchTools!.onResult(
          'browser_observe',
          raw10,
          makeCtx(SEARCHER_MAX_ROUNDS - 2, 'browser_observe'),
        );
        expect(adj10).toBeUndefined();
        managedOutputs.push({
          tool: 'browser_observe',
          raw: obs10,
          returned: (adj10 ?? raw10).output,
        });

        // Round N-1: media_observe & other managed JSON tools emit strict JSON receipts
        const obs11 = JSON.stringify({
          ok: true,
          observationId: 'obs-11',
          finalUrl: 'https://primary.example/media-11',
        });
        const raw11 = {
          title: 'media_observe',
          output: obs11,
          metadata: { finalUrl: 'https://primary.example/media-11' },
        };
        const adj11 = options.researchTools!.onResult(
          'media_observe',
          raw11,
          makeCtx(SEARCHER_MAX_ROUNDS - 1, 'media_observe', 0),
        );
        expect(adj11).toBeUndefined();
        managedOutputs.push({
          tool: 'media_observe',
          raw: obs11,
          returned: (adj11 ?? raw11).output,
        });

        for (const [idx, tool] of (
          [
            'browser_start',
            'browser_action',
            'media_subtitles',
            'research_media_candidate',
          ] as const
        ).entries()) {
          const payload = JSON.stringify({ ok: true, tool, round: SEARCHER_MAX_ROUNDS - 1 });
          const rawManaged = { title: tool, output: payload, metadata: {} };
          const adjManaged = options.researchTools!.onResult(
            tool,
            rawManaged,
            makeCtx(SEARCHER_MAX_ROUNDS - 1, tool, idx + 1),
          );
          expect(adjManaged).toBeUndefined();
          managedOutputs.push({ tool, raw: payload, returned: (adjManaged ?? rawManaged).output });
        }
      } else {
        // Leaf 2 verifies plain-text web_search stays clean on N-2 and web_fetch gets gentle wrap-up on N-1
        const rawSearch = {
          title: 'search',
          output: 'Search hits',
          metadata: { results: [{ url: 'https://primary.example/s-10', snippet: 'hit' }] },
        };
        const adjSearch = options.researchTools!.onResult(
          'web_search',
          rawSearch,
          makeCtx(SEARCHER_MAX_ROUNDS - 2, 'web_search'),
        );
        textOutputs.push({
          round: SEARCHER_MAX_ROUNDS - 2,
          tool: 'web_search',
          returned: (adjSearch ?? rawSearch).output,
        });

        const rawFetch = {
          title: 'fetch',
          output: 'Fetched body',
          metadata: { finalUrl: 'https://primary.example/f-11', chars: 12 },
        };
        const adjFetch = options.researchTools!.onResult(
          'web_fetch',
          rawFetch,
          makeCtx(SEARCHER_MAX_ROUNDS - 1, 'web_fetch'),
        );
        textOutputs.push({
          round: SEARCHER_MAX_ROUNDS - 1,
          tool: 'web_fetch',
          returned: (adjFetch ?? rawFetch).output,
        });
      }
      return finish(
        options,
        `## Conclusion\nConverged ${currentLeaf}\n## Sources\n- https://primary.example/p-${currentLeaf}-1\n## Unverified\nnone\n## Still missing\nnone`,
      );
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: 'Q', workflow: 'fast', tasks: ['managed-json', 'plain-text'] },
      context(invoke),
    );
    expect(result.metadata).toMatchObject({ ok: true, status: 'completed' });
    expect(managedOutputs).toHaveLength(6);
    for (const item of managedOutputs) {
      expect(item.returned).toBe(item.raw);
      expect(() => JSON.parse(item.returned)).not.toThrow();
      expect(item.returned).not.toContain('温和收尾提醒');
    }
    expect(textOutputs[0]?.returned).toBe('Search hits');
    expect(textOutputs[1]?.returned).toContain('温和收尾提醒');
  });

  it('Wave U2 P1-A: synthesizes verified observed evidence digest when a searcher hits cli-native-visible-round-limit-exceeded with empty text', async () => {
    const invoke = vi.fn(async (_session, _role, _vars, options: ExplicitChildInvokeOptions) => {
      readEvidence(options, 'teio-official', { chars: 120 });
      options.onTerminal?.({
        status: 'stopped',
        reason: 'max-rounds',
        content: '',
        committedRounds: SEARCHER_MAX_ROUNDS,
        error: 'cli-native-visible-round-limit-exceeded',
      });
      return {
        content: '',
        terminal: {
          status: 'stopped' as const,
          reason: 'max-rounds' as const,
          content: '',
          committedRounds: SEARCHER_MAX_ROUNDS,
          error: 'cli-native-visible-round-limit-exceeded',
        },
      };
    });
    const result = await dispatchResearcherTool.execute(
      { researchQuestion: '东海帝王原型', workflow: 'fast', tasks: ['赛马娘官网', 'JRA战绩'] },
      context(invoke),
    );
    // Honest partial status & strict contract on observedSources (stopped leaf does not claim completed certification)
    expect(result.metadata).toMatchObject({ ok: false, status: 'partial', observedSources: [] });
    // Yet parent receives the concrete verified URLs & captured excerpts directly instead of "未取得报告。"
    expect(result.output).not.toContain('未取得报告。');
    expect(result.output).toContain('https://primary.example/read-teio-official');
    expect(result.output).toContain('Actual selected passage');
    expect(result.output).toContain('自动汇总的原始工具证据摘要');
  });
});
