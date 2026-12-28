import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchRealiaRefsForAudit } from '../src/nodes/readerAuditRealiaFetch';
import { buildBoundedWorldExtractorChainNodes } from '../src/nodes/worldExtractorBoundedChain';
import * as worldExtractorMod from '../src/nodes/world-extractor-node';
import {
  applyPlotWindowToOutcome,
  applyPromiseOrArcWindowToOutcome,
  formatArcWindow,
  formatEpisodesWindow,
  formatOutlineWindow,
  formatPlotBundleWindow,
  formatPromiseWindow,
  formatSceneGraphWindow,
} from '../src/tool/plotWindowFormatter';
import { registerInternalLegacyReadDelegates } from '../src/tool/internalLegacyDelegates';
import { setExecuteToolFn } from '../src/tool/remote';
import { inspectPlotTool } from '../src/tool/unified-retrieval';
import { registry } from '../src/tool/registry';
import { executeChapterChainAndDecide } from '../src/tool/writeChapter/workflowChainExecution';
import { resolvePreWriteChapterNumber } from '../src/tool/writeChapter/preWriteValveRemediation';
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
  it('keeps <=4 small episodes unwindowed and auto-windows 100 verbose episodes under 32KB', () => {
    const small = makeVerboseEpisodes(4);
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
    expect(planCall[1].question).toContain('motivation：缺失动机');
    expect(planCall[1].candidates.map((c) => c.headline)).toEqual([
      '按审阅意见修正规划并继续写',
      '先讨论规划冲突，暂不开写',
      '我已知晓冲突，直接按当前规划开写',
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

describe('Fix Wave #16B — scene_graph/bundle <32KB, 5-axis concurrency=3, prewrite chapterNumber', () => {
  const makeScenes = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `sc-${i + 1}`,
      episodeId: `ep-${Math.floor(i / 3) + 1}`,
      title: `分场${i + 1}`,
      beat: `场景冲突拍点${i + 1}`,
      detail: '详细动作描写与空间约束说明。'.repeat(55),
    }));

  it('windows 34 and 300 scene_graph nodes strictly under 32KB while expanding target neighbors', () => {
    for (const count of [34, 300]) {
      const raw = JSON.stringify({ nodes: makeScenes(count), edges: [] }, null, 2);
      expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(64_000);
      const res = formatSceneGraphWindow(raw, { targetEpisodeId: 'ep-6' });
      expect(res.windowed).toBe(true);
      expect(Buffer.byteLength(res.output, 'utf8')).toBeLessThan(32_000);
      expect(res.output).toContain('sc-16');
      expect(res.output).toContain('## 其余分场单行索引');
    }
    const bundle = formatPlotBundleWindow(
      [
        { label: '总大纲', toolId: 'outline_read', rawOutput: JSON.stringify({ phases: [] }) },
        {
          label: '多线场景结构',
          toolId: 'scene_graph_read',
          rawOutput: JSON.stringify({ nodes: makeScenes(300) }),
        },
        { label: '伏笔与承诺', toolId: 'query_promise', rawOutput: '伏笔条目。'.repeat(5_000) },
      ],
      { targetEpisodeId: 'ep-6' },
    );
    expect(bundle.windowed).toBe(true);
    expect(Buffer.byteLength(bundle.output, 'utf8')).toBeLessThan(32_000);
  });

  it('keeps target episode scenes in tier-3 centerOnly fallback when only targetEpisodeIndex is provided', () => {
    // 100 episodes × 3 verbose scenes: compact index (~16KB) + 3-episode neighborhood (~18KB)
    // exceeds 24KB so tiers 1 & 2 overflow; tier 3 (centerOnly) must expand only the target
    // episode (~6KB) instead of wrongly selecting the whole-book midpoint (ep-51) and collapsing
    // to 0 expanded scenes.
    const raw = JSON.stringify({ nodes: makeScenes(300), edges: [] }, null, 2);
    const resEp2 = formatSceneGraphWindow(raw, { targetEpisodeIndex: 2 }, 24_000);
    expect(resEp2.windowed).toBe(true);
    expect(resEp2.expandedEpisodes).toBe(3);
    const detailEp2 = resEp2.output.split('## 其余分场单行索引')[0] ?? '';
    expect(detailEp2).toContain('"episodeId": "ep-2"');
    expect(detailEp2).not.toContain('"episodeId": "ep-1"');
    expect(detailEp2).not.toContain('"episodeId": "ep-51"');

    const resEp1 = formatSceneGraphWindow(raw, { targetEpisodeIndex: 1 }, 24_000);
    expect(resEp1.windowed).toBe(true);
    expect(resEp1.expandedEpisodes).toBe(3);
    const detailEp1 = resEp1.output.split('## 其余分场单行索引')[0] ?? '';
    expect(detailEp1).toContain('"episodeId": "ep-1"');
    expect(detailEp1).not.toContain('"episodeId": "ep-2"');
  });

  it('sets DEFAULT_WORLD_EXTRACTOR_MAX_CONCURRENCY=3 and resolves ep-6 chapterNumber without gateEpisode.index', () => {
    expect(worldExtractorMod.DEFAULT_WORLD_EXTRACTOR_MAX_CONCURRENCY).toBe(3);
    expect(resolvePreWriteChapterNumber(undefined, undefined, 'ep-6')).toBe(6);
    expect(resolvePreWriteChapterNumber({ index: 5 }, undefined, 'ep-6')).toBe(6);
    expect(
      resolvePreWriteChapterNumber(
        undefined,
        [{ id: 'a' }, { id: 'b' }, { id: 'custom-ch' }],
        'custom-ch',
      ),
    ).toBe(3);
  });
});

describe('Fix Wave #17B — inspect_plot promise/arc <32KB windowing & source-changed passthrough', () => {
  afterEach(() => {
    setExecuteToolFn(undefined);
    vi.restoreAllMocks();
  });

  it('keeps small payloads raw, windows >100KB promise/arc under 32KB, and keeps source-changed intact', async () => {
    const smallProm = { promises: [{ id: 'p-1', title: '小伏笔', summary: '短' }], beats: [] };
    expect(formatPromiseWindow(JSON.stringify(smallProm)).windowed).toBe(false);
    expect(formatArcWindow(JSON.stringify({ beats: [{ id: 'a-1' }] })).windowed).toBe(false);

    const pFill = '主角在旧码头账册里发现暗印，与第三卷密信交叉验证并埋下反杀线索。'.repeat(14);
    const promises = Array.from({ length: 90 }, (_, i) => {
      const idx = i + 1;
      const fulfilled = idx <= 15;
      return {
        id: `prom-${String(idx).padStart(3, '0')}`,
        title: `伏笔${idx}${idx === 42 ? '·关键' : ''}`,
        summary: `${pFill}（${idx}）`,
        payoffExpectation: `在第${(idx % 12) + 3}集兑现。`,
        status: fulfilled ? 'fulfilled' : 'open',
        paused: idx === 20,
        importance: idx === 42 ? 0.99 : fulfilled ? 0.9 : idx % 10 === 0 ? 0.95 : 0.4,
        category: 'setup_payoff',
        deadlineEpisodeId: idx === 42 ? 'ep-7' : `ep-${(idx % 15) + 1}`,
      };
    });
    const beats = promises.map((p, i) => ({
      id: `pbeat-${i + 1}`,
      promiseId: p.id,
      sceneRef: `sc-${i + 1}`,
      episodeId: i + 1 === 42 ? 'ep-7' : `ep-${(i % 7) + 1}`,
      kind: i % 3 === 0 ? 'plant' : i % 3 === 1 ? 'advance' : 'payoff',
      note: `推进-${i + 1}：${'角色暗中确认线索并隐藏证据。'.repeat(4)}`,
    }));
    const rawProm = JSON.stringify({ interpretation: 'author-intent', promises, beats }, null, 2);

    const aFill = '本集推进主线暗流，人物对既定立场动摇并留下新的因果欠账。'.repeat(16);
    const aBeats = Array.from({ length: 90 }, (_, i) => ({
      id: `abeat-${String(i + 1).padStart(3, '0')}`,
      episodeId: i + 1 === 12 ? 'ep-7' : `ep-${((i + 1) % 10) + 1}`,
      episodeIndex: i + 1,
      arcRef: i + 1 === 12 ? 'arc-main-ep7' : `arc-${((i + 1) % 6) + 1}`,
      arcKind: i % 2 === 0 ? 'volume' : 'line',
      action: (i + 1) % 5 === 0 ? 'close' : 'advance',
      note: `${aFill}（${i + 1}）`,
      grounding: '他把封蜡信件推回烛火阴影里。',
    }));
    const rawArc = JSON.stringify({ beats: aBeats }, null, 2);
    expect(Buffer.byteLength(rawProm, 'utf8')).toBeGreaterThan(100_000);
    expect(Buffer.byteLength(rawArc, 'utf8')).toBeGreaterThan(100_000);

    registerInternalLegacyReadDelegates();
    setExecuteToolFn(async (id) =>
      id === 'query_promise'
        ? { title: id, output: rawProm, metadata: { ok: true, promises, beats } }
        : id === 'query_arc'
          ? { title: id, output: rawArc, metadata: { ok: true, beats: aBeats } }
          : { title: id, output: '{}' },
    );

    const ctx: ToolContext = {
      sessionId: 's-17b',
      projectPath: '/proj',
      abort: new AbortController().signal,
    };
    const pRes = await inspectPlotTool.execute({ mode: 'promise', episodeId: 'ep-7' }, ctx);
    expect(pRes.metadata).toMatchObject({ ok: true, windowed: true });
    expect(pRes.metadata?.promises).toBeUndefined();
    expect(pRes.metadata?.beats).toBeUndefined();
    expect(Buffer.byteLength(pRes.output, 'utf8')).toBeLessThan(32_000);
    const pJson = JSON.parse(pRes.output);
    expect(pJson).toMatchObject({ windowed: true, totalCount: 90 });
    expect(pJson.returnedDetailCount).toBeGreaterThan(0);
    expect(pJson.hint).toContain('episodeId');
    expect(pJson.promises[0]?.id).toBe('prom-042');
    expect(pJson.directory.length).toBeGreaterThan(0);

    const pAll = await inspectPlotTool.execute({ mode: 'promise' }, ctx);
    expect(Buffer.byteLength(pAll.output, 'utf8')).toBeLessThan(32_000);
    expect(
      JSON.parse(pAll.output).promises.every((p: { status: string }) => p.status === 'open'),
    ).toBe(true);

    const aRes = await inspectPlotTool.execute({ mode: 'arc', episodeId: 'ep-7' }, ctx);
    expect(aRes.metadata).toMatchObject({ ok: true, windowed: true });
    expect(aRes.metadata?.beats).toBeUndefined();
    expect(Buffer.byteLength(aRes.output, 'utf8')).toBeLessThan(32_000);
    const aJson = JSON.parse(aRes.output);
    expect(aJson).toMatchObject({ windowed: true, totalCount: 90 });
    expect(aJson.hint).toContain('episodeId');
    expect(aJson.beats[0]?.episodeId).toBe('ep-7');
    expect(aJson.beats.some((b: { id: string }) => b.id === 'abeat-012')).toBe(true);

    const sc = `${'x'.repeat(30_000)} read-context-unavailable:source-changed`;
    const meta = { reason: 'read-context-unavailable:source-changed', sourceChanged: true };
    const out = applyPromiseOrArcWindowToOutcome('promise', {
      ok: true,
      toolId: 'query_promise',
      result: { title: 'query_promise', output: sc, metadata: meta },
    });
    expect(out.result?.output).toBe(sc);
    expect(out.result?.metadata?.windowed).toBeUndefined();
    expect(out.result?.metadata?.sourceChanged).toBe(true);
  });

  it('keeps non-zero details on 450-row Chinese ledgers and emits valid JSON for quote-heavy/array/tiny-budget inputs', () => {
    const bigPromises = Array.from({ length: 450 }, (_, i) => ({
      id: `p-${String(i + 1).padStart(3, '0')}`,
      title: `长篇伏笔条目标题-${i + 1}`,
      summary: `主角在雨夜港口清点旧账册并核对密信暗号（条目${i + 1}）。`.repeat(4),
      status: 'open',
      importance: i === 12 ? 0.99 : 0.5,
      deadlineEpisodeId: i === 12 ? 'ep-9' : `ep-${(i % 20) + 1}`,
    }));
    const pRes = formatPromiseWindow(
      JSON.stringify({ interpretation: 'author-intent', promises: bigPromises, beats: [] }),
      { episodeId: 'ep-9' },
    );
    expect(pRes.windowed).toBe(true);
    expect(pRes.totalBytes).toBeLessThanOrEqual(28_000);
    expect(pRes.returnedDetailCount).toBeGreaterThan(0);
    const pParsed = JSON.parse(pRes.output);
    expect(pParsed.totalCount).toBe(450);
    expect(pParsed.returnedDetailCount).toBe(pRes.returnedDetailCount);
    expect(pParsed.promises).toHaveLength(pRes.returnedDetailCount!);
    expect(pParsed.directory.length).toBeGreaterThan(0);

    const bigArcs = Array.from({ length: 450 }, (_, i) => ({
      id: `a-${String(i + 1).padStart(3, '0')}`,
      episodeId: i === 5 ? 'ep-9' : `ep-${(i % 25) + 1}`,
      episodeIndex: i + 1,
      arcRef: `arc-${(i % 8) + 1}`,
      action: 'advance',
      note: `主线暗流推进与关键人物立场变化记录（${i + 1}）。`.repeat(4),
    }));
    const aRes = formatArcWindow(JSON.stringify({ beats: bigArcs }), { episodeId: 'ep-9' });
    expect(aRes.totalBytes).toBeLessThanOrEqual(28_000);
    expect(aRes.returnedDetailCount).toBeGreaterThan(0);
    const aParsed = JSON.parse(aRes.output);
    expect(aParsed.returnedDetailCount).toBe(aRes.returnedDetailCount);
    expect(aParsed.beats).toHaveLength(aRes.returnedDetailCount!);

    const tinyRes = formatPromiseWindow(JSON.stringify({ promises: bigPromises }), {}, 120);
    expect(tinyRes.totalBytes).toBeLessThanOrEqual(120);
    expect(tinyRes.returnedDetailCount).toBe(0);
    expect(JSON.parse(tinyRes.output)).toMatchObject({ windowed: true, truncated: true });

    const quoteHeavy = JSON.stringify({
      custom: Array.from({ length: 1_500 }, (_, i) => `"带引号\\"与\\\\反斜杠-${i}"`),
    });
    const qRes = formatPromiseWindow(quoteHeavy);
    expect(qRes.totalBytes).toBeLessThanOrEqual(28_000);
    expect(JSON.parse(qRes.output)).toMatchObject({ windowed: true, returnedDetailCount: 0 });

    const topArrObjs = JSON.stringify(bigArcs);
    const arrObjRes = formatArcWindow(topArrObjs, { episodeId: 'ep-9' });
    expect(arrObjRes.totalBytes).toBeLessThanOrEqual(28_000);
    expect(arrObjRes.returnedDetailCount).toBeGreaterThan(0);
    expect(JSON.parse(arrObjRes.output).items).toHaveLength(arrObjRes.returnedDetailCount!);

    const topArrStrings = JSON.stringify(
      Array.from({ length: 1_500 }, (_, i) => `"顶层数组项-${i}：含\\"转义\\""`),
    );
    const arrStrRes = formatPromiseWindow(topArrStrings);
    expect(arrStrRes.totalBytes).toBeLessThanOrEqual(28_000);
    expect(JSON.parse(arrStrRes.output)).toMatchObject({ windowed: true, truncated: true });
  });
});
