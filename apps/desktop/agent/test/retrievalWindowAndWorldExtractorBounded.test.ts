import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchRealiaRefsForAudit } from '../src/nodes/readerAuditRealiaFetch';
import { buildBoundedWorldExtractorChainNodes } from '../src/nodes/worldExtractorBoundedChain';
import * as worldExtractorMod from '../src/nodes/world-extractor-node';
import {
  applyPlotWindowToOutcome,
  formatEpisodesWindow,
  formatOutlineWindow,
} from '../src/tool/plotWindowFormatter';
import { registry } from '../src/tool/registry';
import { executeChapterChainAndDecide } from '../src/tool/writeChapter/workflowChainExecution';
import type { RunSnapshot } from '../src/contracts/run';
import type { ToolContext, ToolDefinition } from '../src/types';

function makeRun(runId = 'run-w15'): RunSnapshot {
  return {
    runId,
    status: 'running',
    currentNodeId: null,
    projectPath: '/test/proj',
    completedNodes: [],
    pendingNodes: [],
    artifacts: {
      'draft.initial': { text: '正文内容' },
      chapter_brief_input: { episodeId: 'ep-1' },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

function makeVerboseEpisodes(count: number): Array<Record<string, unknown>> {
  const filler = '人物在旧港区仓库与线人对质，交换暗码账册并确认潮汐窗口与撤离路线。'.repeat(12);
  return Array.from({ length: count }, (_, i) => {
    const idx = i + 1;
    const vol = Math.floor(i / 25) + 1;
    return {
      id: `ep-${String(idx).padStart(3, '0')}`,
      index: idx,
      title: `第${idx}集 暗潮`,
      phase_ref: `vol-${vol}`,
      phase_title: `第${vol}卷`,
      unit_ref: `unit-${Math.floor(i / 5) + 1}`,
      unit_phase: i % 5 === 4 ? 'harvest' : 'build',
      summary: `${filler}（第${idx}集摘要）`,
      purpose: `推进第${idx}集核心冲突与伏笔回收`,
      core_event: `第${idx}集核心事件：线人反水与暗门开启`,
      hook: `第${idx}集末留悬念`,
      sceneRefs: [`sc-${idx}-a`, `sc-${idx}-b`],
    };
  });
}

describe('Fix Wave #15 — BUG-P1-13 fetchRealiaRefsForAudit', () => {
  const origQueryCraft = registry.get('query_craft');
  afterEach(() => {
    if (origQueryCraft) registry.register(origQueryCraft);
    vi.restoreAllMocks();
  });

  it('bounds concurrency to 2 and preserves completed window hits when a later window times out', async () => {
    let inFlight = 0;
    let peak = 0;
    let callNum = 0;
    const mockTool: ToolDefinition = {
      id: 'query_craft',
      description: 'mock',
      parameters: {} as never,
      async execute(_params, ctx) {
        const current = ++callNum;
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          if (current <= 2) {
            await new Promise((r) => setTimeout(r, 20));
            return {
              title: 'ok',
              output: `## 考据条目-${current}\n内容来自窗口 ${current}`,
              metadata: { count: 1, hits: [{ docId: `doc-${current}`, score: 1 - current * 0.1 }] },
            };
          }
          return await new Promise((resolve) => {
            const onAbort = () => resolve({ title: 'aborted', output: '', metadata: { count: 0 } });
            if (ctx.abort?.aborted) onAbort();
            else ctx.abort?.addEventListener('abort', onAbort, { once: true });
          });
        } finally {
          inFlight -= 1;
        }
      },
    };
    registry.register(mockTool);

    const draft = '考据段落。'.repeat(1_000); // > 3 windows
    const res = await fetchRealiaRefsForAudit('/test/proj', draft, 'multi-review-agent', {
      timeoutMs: 120,
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(res).toContain('考据条目-1');
    expect(res).toContain('考据条目-2');
  });
});

describe('Fix Wave #15 — BUG-P1-14 plotWindowFormatter', () => {
  it('keeps <=10 small episodes unwindowed and auto-windows 100 verbose episodes under 35KB', () => {
    const small = makeVerboseEpisodes(5);
    const smallRes = formatEpisodesWindow(small, 'small raw output');
    expect(smallRes.windowed).toBe(false);
    expect(smallRes.output).toBe('small raw output');

    const hundred = makeVerboseEpisodes(100);
    const raw = hundred.map((e) => JSON.stringify(e)).join('\n');
    expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(64_000);

    const res = formatEpisodesWindow(hundred, raw, { targetEpisodeIndex: 50 });
    expect(res.windowed).toBe(true);
    expect(Buffer.byteLength(res.output, 'utf8')).toBeLessThan(35_000);
    expect(res.output).toContain('## 全书卷目录摘要');
    expect(res.output).toContain('## 当前/目标窗口完整细纲');
    expect(res.output).toContain('## 其余集单行索引');
    expect(res.output).toContain('ep-048');
    expect(res.output).toContain('ep-050');
    expect(res.output).toContain('ep-052');
  });

  it('honors explicit volumeIndex, phaseId, from/to range, and compact mode', () => {
    const hundred = makeVerboseEpisodes(100);
    const raw = 'x'.repeat(5_000);

    const byRange = formatEpisodesWindow(hundred, raw, {
      fromEpisodeIndex: 10,
      toEpisodeIndex: 12,
    });
    expect(byRange.windowed).toBe(true);
    expect(byRange.expandedEpisodes).toBe(3);

    const byPhase = formatEpisodesWindow(hundred, raw, { phaseId: 'vol-2' });
    expect(byPhase.windowed).toBe(true);
    expect(byPhase.output).toContain('[vol-2]');

    const compact = formatEpisodesWindow(hundred, raw, { compact: true });
    expect(compact.windowed).toBe(true);
    expect(compact.expandedEpisodes).toBe(0);
    expect(Buffer.byteLength(compact.output, 'utf8')).toBeLessThan(20_000);

    const wrapped = applyPlotWindowToOutcome(
      'episodes',
      {
        ok: true,
        toolId: 'project_structured_read',
        result: { title: 'eps', output: raw, metadata: { count: 100, episodes: hundred } },
      },
      { mode: 'episodes' },
      { fromEpisodeIndex: 2, toEpisodeIndex: 4 },
    );
    expect(wrapped.result?.metadata?.windowed).toBe(true);
    expect(wrapped.result?.metadata?.episodes).toBeUndefined();
    expect(Buffer.byteLength(wrapped.result!.output, 'utf8')).toBeLessThan(35_000);
  });

  it('auto-windows oversized outline JSON under 35KB', () => {
    const phases = Array.from({ length: 12 }, (_, i) => ({
      id: `vol-${i + 1}`,
      title: `卷${i + 1}`,
      summary: `第${i + 1}卷概要`.repeat(30),
      story_units: Array.from({ length: 20 }, (__, j) => ({
        id: `u-${i}-${j}`,
        detail: '剧情节点细化说明。'.repeat(20),
      })),
    }));
    const raw = JSON.stringify({ phases }, null, 2);
    expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(45_000);
    const res = formatOutlineWindow(raw, { phaseId: 'vol-3' });
    expect(res.windowed).toBe(true);
    expect(Buffer.byteLength(res.output, 'utf8')).toBeLessThan(35_000);
    expect(res.output).toContain('[vol-3]');

    const byVol = formatOutlineWindow(raw, { volumeIndex: 2 });
    expect(byVol.windowed).toBe(true);
    expect(byVol.output).toContain('展开 1 项');
    const detailSection = byVol.output.split('## 展开卷详情')[1] ?? '';
    expect(detailSection).toContain('"id": "vol-2"');
    expect(detailSection).not.toContain('"id": "vol-3"');
  });
});

describe('Fix Wave #15 — BUG-P0-18 buildBoundedWorldExtractorChainNodes', () => {
  afterEach(() => vi.restoreAllMocks());

  it('runs 5 axes with bounded concurrency <= 3, deterministic order, and evicts prefetch cache on axis error', async () => {
    let inFlight = 0;
    let peak = 0;
    let failEmotional = false;
    const completedOrder: string[] = [];
    vi.spyOn(worldExtractorMod, 'createWorldExtractorNode').mockImplementation((axis) => ({
      contract: {
        nodeId: `world-extractor-${axis}`,
        displayName: axis,
        inputSchemaName: 's',
        outputSchemaName: 'o',
        requiredArtifactKeys: [],
        producedArtifactKeys: [`world_events.${axis}`],
        sideEffects: ['call_model'],
      },
      async run() {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        const delay = axis === 'physical' ? 60 : axis === 'cognitive' ? 40 : 15;
        await new Promise((r) => setTimeout(r, delay));
        inFlight -= 1;
        completedOrder.push(axis);
        if (failEmotional && axis === 'emotional') throw new Error('boom-emotional');
        return { stateKey: `world_events.${axis}`, artifact: { axis } };
      },
    }));

    const defs = buildBoundedWorldExtractorChainNodes({
      llmDeps: { generate: vi.fn() },
      streamWrap: (_id, _r, d) => d,
    });
    const okRun = makeRun('run-concurrency-ok');
    const okKeys: string[] = [];
    for (const def of defs)
      okKeys.push((await def.node.run({ run: okRun, requirement: 'ep-1' })).stateKey);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(peak).toBeLessThanOrEqual(3);
    expect(completedOrder).toHaveLength(5);
    expect(okKeys).toEqual([
      'world_events.physical',
      'world_events.cognitive',
      'world_events.emotional',
      'world_events.relational',
      'world_events.factional',
    ]);

    failEmotional = true;
    completedOrder.length = 0;
    const errRun = makeRun('run-concurrency-err');
    const runAxis = (i: number) => defs[i]!.node.run({ run: errRun, requirement: 'ep-1' });
    expect((await runAxis(0)).stateKey).toBe('world_events.physical');
    expect((await runAxis(1)).stateKey).toBe('world_events.cognitive');
    await expect(runAxis(2)).rejects.toThrow('boom-emotional');
    expect(completedOrder).toHaveLength(5);
    await runAxis(3);
    expect(completedOrder).toHaveLength(6);
  });

  it('falls back to running an individual axis directly when resumed past physical', async () => {
    const spy = vi
      .spyOn(worldExtractorMod, 'createWorldExtractorNode')
      .mockImplementation((axis) => ({
        contract: {
          nodeId: `world-extractor-${axis}`,
          displayName: axis,
          inputSchemaName: 's',
          outputSchemaName: 'o',
          requiredArtifactKeys: [],
          producedArtifactKeys: [`world_events.${axis}`],
          sideEffects: ['call_model'],
        },
        async run() {
          return { stateKey: `world_events.${axis}`, artifact: { resumed: true } };
        },
      }));
    const defs = buildBoundedWorldExtractorChainNodes({
      llmDeps: { generate: vi.fn() },
      streamWrap: (_id, _r, d) => d,
    });
    const res = await defs[1]!.node.run({ run: makeRun('run-resumed'), requirement: 'ep-1' });
    expect(res).toEqual({ stateKey: 'world_events.cognitive', artifact: { resumed: true } });
    expect(spy).toHaveBeenCalledTimes(5);
  });
});

describe('Fix Wave #15 — P1-5 plan escalation copy without draft', () => {
  it('uses planning-specific options for planEscalateAtDispatch and keeps draft copy otherwise', async () => {
    const register = vi.fn(async () => ({ selectedHeadline: 'ok' }));
    const makeCtx = () =>
      ({
        projectPath: '/test/proj',
        sessionId: 'sess-1',
        abort: new AbortController().signal,
        questionChannel: { register },
        skillExecutor: {
          runChapterChain: vi.fn(),
        },
      }) as unknown as ToolContext;

    const baseArgs = {
      params: { episodeId: 'ep-5' } as never,
      project: { episode_outlines: [], novelChapters: [], creativePreferences: undefined } as never,
      initialArtifacts: {},
      gateState: {
        continuation: false,
        landingPlan: { stem: 'ch05', title: 'Ch5' },
        landingTarget: 'ch05',
        executionLanding: true,
      } as never,
      control: () => ({}),
    };

    const planCtx = makeCtx();
    vi.mocked(planCtx.skillExecutor!.runChapterChain!).mockResolvedValueOnce({
      runId: 'run-plan-esc',
      status: 'paused',
      escalatePause: true,
      errors: [],
      planEscalate: {
        verdict: 'escalate',
        loopLabel: 'plan',
        summary: '分场动机冲突',
        findings: [{ dimension: 'motivation', severity: 'hard', note: '缺失动机' }],
      },
    } as never);
    await executeChapterChainAndDecide({ ...baseArgs, ctx: planCtx });
    const planCall = register.mock.calls[0] as unknown as [
      string,
      { question: string; candidates: Array<{ headline: string }> },
    ];
    expect(planCall[1].question).not.toContain('保留草稿');
    expect(planCall[1].candidates.map((c) => c.headline)).toEqual([
      '按审阅意见修正规划并继续写',
      '先讨论规划冲突，暂不开写',
    ]);

    const draftCtx = makeCtx();
    vi.mocked(draftCtx.skillExecutor!.runChapterChain!).mockResolvedValueOnce({
      runId: 'run-draft-esc',
      status: 'paused',
      escalatePause: true,
      errors: [],
    } as never);
    await executeChapterChainAndDecide({ ...baseArgs, ctx: draftCtx });
    const draftCall = register.mock.calls[1] as unknown as [
      string,
      { question: string; candidates: Array<{ headline: string }> },
    ];
    expect(draftCall[1].candidates.map((c) => c.headline)).toEqual([
      '保留草稿，先讨论问题',
      '保留草稿，结束本轮',
    ]);
  });
});
