import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBuiltinTools } from '../src/tool/builtin';
import { formatSceneGraphWindow } from '../src/tool/plotSceneGraphWindow';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import { boundedAllowedEpisodeIdSet } from '../src/tool/unified-retrieval';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { createReadonlyConvergenceGuard } from '../src/runtime/workflow/childReadonlyGuards';
import { postProcessNativeToolDispatch } from '../src/runtime/workflow/nativeToolDispatchPostProcess';
import { createAgentPathologyGuards } from '../src/runtime/agentPathologyGuards';
import { getSharedRuntimeThreePointTrace } from '../src/runtime/workflow/runtimeThreePointTrace';
import {
  createWriterNode,
  isTransientWriterTransportError,
  WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS,
  WRITER_READONLY_TOOL_IDS,
} from '../src/nodes/writer-node';
import { closeDb } from '../src/agent/persistence';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import type { ToolContext, ToolDefinition } from '../src/types';

registerBuiltinTools();

const SAMPLE_PROJECT_YAML = [
  'meta: { id: proj-retry-council, title: 测试书, version: 1 }',
  'episode_outlines:',
  '  - { id: ep-1, index: 0, title: 第一章 }',
  '  - { id: ep-2, index: 1, title: 第二章 }',
  '  - { id: ep-3, index: 2, title: 第三章 }',
  'novel:',
  '  chapters:',
  '    - { id: ch-1, title: 第一章, sort_order: 0, sections: [{ id: s1, sort_order: 0, content_file: chapters/ch-1.md }] }',
  '    - { id: ch-2, title: 第二章, sort_order: 1, sections: [{ id: s2, sort_order: 0, content_file: chapters/ch-2.md }] }',
  '    - { id: ch-3, title: 第三章, sort_order: 2, sections: [{ id: s3, sort_order: 0, content_file: chapters/ch-3.md }] }',
  '',
].join('\n');

function buildFilteredChapterListResult(
  entries: ReadonlyArray<{ ep: string; line: string }>,
  readContext: ToolContext['readContext'],
) {
  const allowed = boundedAllowedEpisodeIdSet(readContext);
  const visible = allowed ? entries.filter((e) => allowed.has(e.ep)) : entries;
  return {
    title: 'chapter_list',
    output: visible.map((v) => v.line).join('\n'),
    metadata: { ok: true, count: visible.length },
  };
}

const VALID_BRIEF = {
  plan: '按规划起草本章',
  execution_plan: [{ scene_ref: 'sc-1', beat_coverage: '推开塔楼铁门' }],
  entries: [{ ref: 'ch-1', kind: 'chapter', key_facts: [{ fact: '雨夜潜入', source: '第1章' }] }],
  issues: [],
  deviations: [],
};

const VALID_DRAFT = {
  title: '第二章',
  text: '雨丝斜切过塔楼窗沿，沈砚合上手里的铜印，缓步推开铁门。'.repeat(20),
  summary: '沈砚推开铁门。',
};

const VALID_DECLARATION = {
  present: ['沈砚'],
  mentioned: [],
  synopsis: '沈砚在雨夜推开塔楼铁门。',
};

function makeProjectDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-w19b-agent-'));
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(path.join(dir, 'project.yaml'), SAMPLE_PROJECT_YAML, 'utf-8');
  return dir;
}

function makeAllWriterTools(): Map<string, ToolDefinition> {
  const m = new Map<string, ToolDefinition>();
  for (const id of WRITER_READONLY_TOOL_IDS) {
    m.set(id, {
      id,
      description: id,
      parameters: {} as ToolDefinition['parameters'],
      execute: async () => ({ title: id, output: 'ok', metadata: { ok: true } }),
    });
  }
  return m;
}

function makeRun(projectPath: string, chapterBrief: Record<string, unknown>): RunSnapshot {
  return {
    id: 'run-w19b',
    workflowId: 'chapter-chain',
    projectPath,
    status: 'running',
    artifacts: {
      chapter_brief: chapterBrief,
      chapter_brief_input: { episodeId: 'ep-2' },
    },
    checkpoints: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as RunSnapshot;
}

describe('Worker 19B agent convergence, retrieval & writer retry guards', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setExecuteToolFn(undefined);
    for (const dir of tempDirs.splice(0)) {
      closeDb(dir);
      rmBestEffort(dir);
    }
  });

  it('strips tools on readonly council final round and never marks final-round guidance as isError', async () => {
    const projectPath = makeProjectDir();
    tempDirs.push(projectPath);
    setExecuteToolFn(async () => ({
      title: 'ok',
      output: '真实证据：角色A在第1章持有钥匙。',
      metadata: { ok: true },
    }));

    const dummyTool: ToolDefinition = {
      id: 'recall_story',
      description: 'recall',
      parameters: {} as ToolDefinition['parameters'],
      execute: async () => ({ title: 'recall_story', output: '证据A', metadata: { ok: true } }),
    };
    const guard = createReadonlyConvergenceGuard({
      role: 'council-member-agent',
      maxRounds: 3,
      tools: [dummyTool],
    });
    expect(guard.isFinalRoundDisabled()).toBe(false);
    await guard.wrappedTools[0]!.execute({}, { projectPath } as ToolContext);
    expect(guard.isFinalRoundDisabled()).toBe(false);
    await guard.wrappedTools[0]!.execute({}, { projectPath } as ToolContext);
    expect(guard.isFinalRoundDisabled()).toBe(true);

    // Even if a tool call still arrives on the final round, post-processing must return isError: false
    const finalRes = await guard.wrappedTools[0]!.execute({}, { projectPath } as ToolContext);
    expect(finalRes.metadata?.reason).toBe('readonly-final-round-tools-disabled');
    const guards = createAgentPathologyGuards();
    const post = postProcessNativeToolDispatch({
      args: {
        sessionId: 's-council',
        session: { id: 's-council', projectPath, messages: [] } as never,
        requestId: 'req-1',
        lane: 'child',
        tools: guard.wrappedTools,
        modelRef: undefined,
        abort: new AbortController().signal,
        maxRounds: 3,
      } as never,
      call: { callId: 'c1', toolName: 'recall_story', args: {}, sourceMessageId: 'm3' },
      dispatched: {
        content: finalRes.output,
        toolResults: [
          {
            toolCallId: 'c1',
            toolName: 'recall_story',
            output: finalRes.output,
            metadata: finalRes.metadata,
          },
        ],
      },
      ephemeralCarrier: false,
      traceCallId: 'trace-1',
      repeatedVerdict: { status: 'ok', count: 1 },
      researchResults: [],
      exemptGateHoldRounds: new Set(),
      seenToolRoundIds: new Set(['m1', 'm2', 'm3']),
      pathologyGuards: guards,
      threePointTrace: getSharedRuntimeThreePointTrace(),
      hasPendingQuestion: () => false,
      state: {
        activeMethodology: undefined,
        activeOverlay: undefined,
        pendingMidTurnMethodologyCallId: undefined,
        presentedResult: false,
        currentToolRoundHadProgress: false,
        lastToolOutcomeSignature: undefined,
        pendingPathologyConvergenceNote: undefined,
        pathologyConvergenceTriggered: false,
        fallbackGateHoldCount: 0,
      },
    });
    expect(post.isError).toBe(false);

    // End-to-end: resolveTools() returns [] once readonly child enters final round
    const observedResolvedToolCounts: number[] = [];
    let step = 0;
    const gen = vi.fn<GenerateFn>(async () => {
      step += 1;
      if (step <= 2) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            { id: `tc-${step}`, name: 'recall_story', arguments: JSON.stringify({ mode: 'list' }) },
          ],
        };
      }
      return { content: '最终议会结论：按证据执行。', finishReason: 'stop' };
    });
    const ports = scriptedNativePorts(gen);
    const origRunChild = ports.runNativeChild;
    ports.runNativeChild = vi.fn(async (input, execTool) => {
      const wrappedExec = async (call: Parameters<typeof execTool>[0]) => {
        const out = await execTool(call);
        if (input.resolveTools) {
          observedResolvedToolCounts.push((await input.resolveTools()).length);
        }
        return out;
      };
      return origRunChild(input, wrappedExec);
    });
    const runtime = createWorkflowRuntime({ generate: gen, nativeDialogue: ports });
    const parent = runtime.createSession({ agentName: 'leader', projectPath });
    const result = await runtime.runAgentWithExplicitSystem(
      parent.id,
      'researcher-agent',
      { brief: '分析本章转折' },
      { allowedTools: ['recall_story'], maxRounds: 3 },
    );
    expect(result.content).toContain('最终议会结论');
    expect(observedResolvedToolCounts).toEqual([1, 0]);
  });

  it('supports read_chapters(full_text) with fromIndex/toIndex via authoritative chapter_list, enforces range cap & horizon, and mitigates snapshot/atlas friction', async () => {
    const projectPath = makeProjectDir();
    tempDirs.push(projectPath);
    const delegated: Array<{ toolId: string; params: Record<string, unknown> }> = [];
    setExecuteToolFn(async (toolId, params, execCtx) => {
      delegated.push({ toolId, params: params as Record<string, unknown> });
      if (toolId === 'chapter_list') {
        return buildFilteredChapterListResult(
          [
            { ep: 'ep-1', line: 'ch-1.md: 第一章' },
            { ep: 'ep-2', line: 'ch-2.md: 第二章' },
            { ep: 'ep-3', line: 'ch-3.md: 第三章' },
          ],
          execCtx?.readContext,
        );
      }
      if (toolId === 'chapter_read') {
        const chId = String((params as { chapterId?: string }).chapterId ?? '');
        return {
          title: `chapter_read:${chId}`,
          output: `正文内容(${chId}): ${'甲'.repeat(200)}`,
          metadata: { ok: true },
        };
      }
      if (toolId === 'build_world_snapshot') {
        return {
          title: 'build_world_snapshot',
          output: '快照查询失败: workbench-session-not-found',
          metadata: { ok: false, error: 'workbench-session-not-found' },
        };
      }
      if (toolId === 'query_world_slice') {
        return {
          title: 'query_world_slice',
          output: '## 世界切片\n- ep-1: 沈砚到达黑塔',
          metadata: { ok: true },
        };
      }
      if (toolId === 'atlas_scene_readback') {
        return {
          title: 'atlas_scene_readback',
          output: 'atlas-read-budget',
          metadata: { ok: false, error: 'atlas-read-budget' },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const readChapters = registry.get('read_chapters')!;
    const ctx = { sessionId: 's1', projectPath } as ToolContext;
    const mkBoundedRc = (includeTargetPreEdit: boolean) =>
      ({
        h: { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit },
        pov: { kind: 'author' },
        t: { kind: 'unknown', reason: 'none' },
        presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2', 'ep-3'] },
      }) as unknown as ToolContext['readContext'];

    expect([...(boundedAllowedEpisodeIdSet(mkBoundedRc(false)) ?? [])]).toEqual(['ep-1']);
    expect([...(boundedAllowedEpisodeIdSet(mkBoundedRc(true)) ?? [])]).toEqual(['ep-1', 'ep-2']);

    const single = await readChapters.execute({ mode: 'full_text', fromIndex: 1, toIndex: 1 }, ctx);
    expect(single.metadata?.ok).toBe(true);
    expect(single.output).toContain('正文内容(ch-2)');

    const bounded = await readChapters.execute(
      { mode: 'full_text', fromIndex: 0, toIndex: 2 },
      { ...ctx, readContext: mkBoundedRc(false) },
    );
    expect(bounded.metadata?.ok).toBe(true);
    expect(bounded.output).toContain('ch-1');
    expect(bounded.output).not.toContain('ch-2');
    expect(bounded.output).not.toContain('ch-3');

    // Too wide range (>5) returns clear self-correction guidance
    const tooWide = await readChapters.execute(
      { mode: 'full_text', fromIndex: 1, toIndex: 8 },
      ctx,
    );
    expect(tooWide.metadata?.ok).toBe(false);
    expect(tooWide.metadata?.reason).toBe('index-range-too-wide');

    // inspect_world(snapshot) falls back to query_world_slice on workbench-session-not-found
    const inspectWorld = registry.get('inspect_world')!;
    const snap = await inspectWorld.execute({ mode: 'snapshot' }, ctx);
    expect(snap.metadata?.ok).toBe(true);
    expect(snap.metadata?.fallbackFrom).toBe('build_world_snapshot');
    expect(snap.output).toContain('沈砚到达黑塔');

    // inspect_atlas(scene_readback) passes bounded default limit=20 and appends self-correction hint
    const inspectAtlas = registry.get('inspect_atlas')!;
    const atlasRes = await inspectAtlas.execute({ mode: 'scene_readback' }, ctx);
    const atlasCall = delegated.find((d) => d.toolId === 'atlas_scene_readback');
    expect(atlasCall?.params.limit).toBe(20);
    expect(atlasRes.output).toContain('inspect_atlas(mode="capabilities")');
  });

  it('auto-retries writer-node once on pre-prose acp-spike transport drop, bounds Phase 1 budget, and never retries abort', async () => {
    expect(isTransientWriterTransportError(new Error('acp-spike-terminal-with-pending-tool'))).toBe(
      true,
    );
    expect(isTransientWriterTransportError(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(
      isTransientWriterTransportError(new Error('read-context-unavailable:source-changed')),
    ).toBe(false);

    const projectPath = makeProjectDir();
    tempDirs.push(projectPath);
    const tools = makeAllWriterTools();

    // 1. Phase 1 transient drop -> 1 clean retry succeeds with bounded Phase 1 budget (<= 8)
    let phase1Calls = 0;
    let observedPhase1Budget: number | undefined;
    const stopped = (payload: unknown, tag: string) => ({
      status: 'stopped' as const,
      content: `${JSON.stringify(payload)}\n${tag}`,
      messages: [],
      rounds: 1,
    });
    const createLoop1 = vi.fn(async () => ({
      loop: (loopArgs: { phase?: string; budget: number }) => async () => {
        if (loopArgs.phase === 'verification') {
          observedPhase1Budget = loopArgs.budget;
          if (++phase1Calls === 1) throw new Error('acp-spike-terminal-with-pending-tool');
          return stopped(VALID_BRIEF, '<RESEARCH_BRIEF_READY>');
        }
        return loopArgs.phase === 'writing'
          ? stopped(VALID_DRAFT, '<DRAFT_READY>')
          : stopped(VALID_DECLARATION, '<CAST_DECLARATION_READY>');
      },
    }));
    const node1 = createWriterNode({
      generate: vi.fn() as unknown as GenerateFn,
      createNativeLoop: createLoop1 as never,
      resolveTool: (id) => tools.get(id),
    });
    const res1 = await node1.run({
      run: makeRun(projectPath, { goal: '推进调查线', scenes: [{ id: 'sc-1', summary: '推门' }] }),
    } as never);
    expect(res1.stateKey).toBe('draft.initial');
    expect(phase1Calls).toBe(2);
    expect(observedPhase1Budget).toBe(WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS);

    // 2. AbortError must never retry
    let abortCalls = 0;
    const createLoopAbort = vi.fn(async () => ({
      loop: () => async () => {
        abortCalls += 1;
        throw new DOMException('cancelled', 'AbortError');
      },
    }));
    const nodeAbort = createWriterNode({
      generate: vi.fn() as unknown as GenerateFn,
      createNativeLoop: createLoopAbort as never,
      resolveTool: (id) => tools.get(id),
    });
    await expect(
      nodeAbort.run({ run: makeRun(projectPath, { goal: '推进' }) } as never),
    ).rejects.toThrow();
    expect(abortCalls).toBe(1);
  });

  it('centers plotSceneGraphWindow on sceneId="sc-7-1" within 32KB budget and respects horizon filtering', async () => {
    const nodes = Array.from({ length: 10 }, (_, idx) => {
      const ep = idx + 1;
      return [1, 2].map((n) => ({
        id: `sc-${ep}-${n}`,
        episodeId: `ep-${ep}`,
        title: `第${ep}章场景${n}`,
        goal: `第${ep}章核心推进目标与线索埋设`.repeat(10),
      }));
    }).flat();
    const raw = JSON.stringify({ nodes, edges: [{ from: 'sc-7-1', to: 'sc-7-2' }] });
    const centered = formatSceneGraphWindow(raw, { targetSceneId: 'sc-7-1' });
    expect(centered.windowed).toBe(true);
    expect(Buffer.byteLength(centered.output, 'utf8')).toBeLessThanOrEqual(32_000);
    expect(centered.output).toContain('聚焦场次 sc-7-1');
    const detailSection = centered.output.split('## 其余分场单行索引')[0] ?? '';
    expect(detailSection).toContain('"id": "sc-7-1"');
    expect(detailSection).not.toContain('"id": "sc-1-1"');

    // Inspect plot tool end-to-end forwarding of sceneId without leaking future unseen scenes
    setExecuteToolFn(async (toolId) => {
      if (toolId === 'scene_graph_read') {
        return { title: 'sg', output: raw, metadata: { ok: true } };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });
    const sgProjectPath = makeProjectDir();
    tempDirs.push(sgProjectPath);
    const inspectPlot = registry.get('inspect_plot')!;
    const toolRes = await inspectPlot.execute({ mode: 'scene_graph', sceneId: 'sc-7-1' }, {
      sessionId: 's-sg',
      projectPath: sgProjectPath,
    } as ToolContext);
    expect(toolRes.metadata?.ok).toBe(true);
    expect(toolRes.metadata?.sceneId).toBe('sc-7-1');
    expect(toolRes.output.split('## 其余分场单行索引')[0] ?? '').toContain('"id": "sc-7-1"');

    const unseen = formatSceneGraphWindow(raw, { targetSceneId: 'sc-99-1' });
    expect(unseen.output).toContain('当前可见范围内未命中场次 sc-99-1');
    expect(unseen.output).not.toContain('"id": "sc-99-1"');
  });

  it('maps 1-based chapterNumber via authoritative chapter_list, forwards source-changed/unavailable fail-closed, and leaks zero adult_only chapters', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-read-chapters-idx-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    const yamlWithAdult = [
      'meta: { id: proj-6ch, title: 六章测试书, version: 1 }',
      'episode_outlines:',
      ...Array.from(
        { length: 6 },
        (_, i) => `  - { id: ep-${i + 1}, index: ${i}, title: 第${i + 1}章 }`,
      ),
      '  - { id: ep-adult, index: 6, title: 隐藏成人章 }',
      'novel:',
      '  chapters:',
      ...Array.from(
        { length: 6 },
        (_, i) =>
          `    - { id: ch-${i + 1}, title: 第${i + 1}章, sort_order: ${i}, episodeRefs: [ep-${i + 1}] }`,
      ),
      '    - { id: ch-adult-secret, title: 隐藏成人章, sort_order: 6, distribution_mode: internal_unlocked, episodeRefs: [ep-adult] }',
      '',
    ].join('\n');
    writeFileSync(path.join(dir, 'project.yaml'), yamlWithAdult, 'utf-8');

    let shellListMode: 'public-6' | 'all-ages-2' | 'source-changed' = 'public-6';
    const seenCalls: string[] = [];
    setExecuteToolFn(async (toolId, params, execCtx) => {
      seenCalls.push(toolId);
      if (toolId === 'chapter_list') {
        if (shellListMode === 'source-changed') {
          return {
            title: 'chapter_list',
            output: 'read-context-unavailable:source-changed',
            metadata: {
              ok: false,
              reason: 'read-context-unavailable:source-changed',
              readContextStatus: 'unavailable',
            },
          };
        }
        const count = shellListMode === 'all-ages-2' ? 2 : 6;
        const base = Array.from({ length: count }, (_, i) => ({
          ep: `ep-${i + 1}`,
          line: `ch-${i + 1}.md: 第${i + 1}章`,
        }));
        return buildFilteredChapterListResult(base, execCtx?.readContext);
      }
      if (toolId === 'chapter_read') {
        return {
          title: 'chapter_read',
          output: `正文内容(${String(params.chapterId)})`,
          metadata: { ok: true },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const readChapters = registry.get('read_chapters')!;
    const ctx = { sessionId: 's-idx', projectPath: dir } as ToolContext;
    const unavailRc = (reason: string) =>
      ({
        h: { kind: 'unavailable', reason },
        pov: { kind: 'author' },
        t: { kind: 'unknown', reason: 'none' },
      }) as unknown as ToolContext['readContext'];

    const outOfRange = await readChapters.execute(
      { mode: 'full_text', fromIndex: 6, toIndex: 6 },
      ctx,
    );
    expect(outOfRange.metadata).toMatchObject({ ok: false, reason: 'index-out-of-range' });
    expect(outOfRange.output).toContain('共 6 章');
    expect(outOfRange.output).toContain('0..5');
    expect(outOfRange.output).toContain('ch-6');
    expect(outOfRange.output).not.toContain('ch-adult-secret');

    const byNumber = await readChapters.execute({ mode: 'full_text', chapterNumber: 6 }, ctx);
    expect(byNumber.metadata?.ok).toBe(true);
    expect(byNumber.output).toContain('正文内容(ch-6)');

    const numOut = await readChapters.execute({ mode: 'full_text', chapterNumber: 7 }, ctx);
    expect(numOut.metadata).toMatchObject({ ok: false, reason: 'chapter-number-out-of-range' });
    expect(numOut.output).toContain('1..6');
    expect(numOut.output).toContain('ch-6');

    const boundedOut = await readChapters.execute(
      { mode: 'full_text', fromIndex: 5, toIndex: 5 },
      {
        ...ctx,
        readContext: {
          h: { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: false },
          pov: { kind: 'author' },
          t: { kind: 'unknown', reason: 'none' },
          presentationOrder: {
            orderedEpisodeIds: ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5', 'ep-6'],
          },
        } as unknown as ToolContext['readContext'],
      },
    );
    expect(boundedOut.metadata?.ok).toBe(false);
    expect(boundedOut.output).toContain('共 2 章');
    expect(boundedOut.output).toContain('ch-2');
    expect(boundedOut.output).not.toContain('ch-3');
    expect(boundedOut.output).not.toContain('ch-6');

    seenCalls.length = 0;
    const localDrift = await readChapters.execute(
      { mode: 'full_text', fromIndex: 99, toIndex: 99 },
      { ...ctx, readContext: unavailRc('source-changed') },
    );
    expect(localDrift.metadata).toMatchObject({
      ok: false,
      sourceChanged: true,
      reason: 'read-context-unavailable:source-changed',
    });
    expect(seenCalls).toEqual([]);

    const localUnavailable = await readChapters.execute(
      { mode: 'full_text', chapterNumber: 1 },
      { ...ctx, readContext: unavailRc('ancestor-unavailable') },
    );
    expect(localUnavailable.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable:ancestor-unavailable',
    });

    shellListMode = 'source-changed';
    const shellDrift = await readChapters.execute({ mode: 'full_text', chapterNumber: 99 }, ctx);
    expect(shellDrift.metadata).toMatchObject({
      ok: false,
      sourceChanged: true,
      reason: 'read-context-unavailable:source-changed',
    });

    shellListMode = 'all-ages-2';
    const adultByIndex = await readChapters.execute(
      { mode: 'full_text', fromIndex: 2, toIndex: 2 },
      ctx,
    );
    const adultByNumber = await readChapters.execute({ mode: 'full_text', chapterNumber: 3 }, ctx);
    const adultByEp = await readChapters.execute({ mode: 'full_text', episodeId: 'ep-adult' }, ctx);
    for (const res of [adultByIndex, adultByNumber, adultByEp]) {
      expect(res.metadata?.ok).toBe(false);
      expect(res.output).not.toContain('ch-adult-secret');
      expect(res.output).not.toContain('共 7 章');
      expect(res.output).not.toContain('共 3 章');
    }
    expect(adultByIndex.output).toContain('共 2 章');
    expect(adultByNumber.output).toContain('1..2');
  });
});
