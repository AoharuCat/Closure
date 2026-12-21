import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  closureStoryQuerySchema,
  episodeOutlineSchema,
  sceneNodeSchema,
  type EpisodeOutline,
  type NativeReadContext,
  type SceneGraph,
  type UnifiedRetrievalToolId,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn, type ExecuteToolFn } from '../src/tool/remote';
import { classifyTool } from '../src/runtime/toolPolicy';
import { BRIDGE_TOOL_FACE } from '../src/agent/bridgeExecutor';
import {
  ARCHIVE_QUERY_TOOLS,
  ARCHIVE_SUPPLEMENTAL_READONLY_TOOLS,
  FACADE_COMPOSITE_ARCHIVE_RECIPE,
  archiveReadHash,
  createResearchArchiveDependencyCapture,
  isArchiveProofExpectedForFacade,
  isUnprovedResearchArchiveTool,
  isUnqualifiedArchiveSourceCall,
  linkResearchArchiveDispatchResult,
  researchArchiveDispatchSource,
} from '../src/nodes/research-archive-dependencies';
import { executeGrantedTool } from '../src/gateway/dispatch';
import { canonicalJsonString } from '../src/gateway/canonical';
import { fixtureChapterTool } from './chapterToolFixture';
import { rmBestEffort } from './rmBestEffort';
import {
  EPISODE_PLANNER_ALLOWED_TOOLS,
  STORY_PLANNER_ALLOWED_TOOLS,
} from '../src/tool/dispatch-planners';
import { RESEARCHER_ALLOWED_TOOLS } from '../src/tool/dispatch-researcher';
import {
  REVISION_OPTIMIZER_ALLOWED_TOOLS,
  createRevisionOptimizerNode,
} from '../src/nodes/revision-optimizer-node';
import {
  STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE,
  buildCurvesPreloadSection,
  buildEpisodeAnchorsSection,
  buildStaticOverviewAnchorsSection,
} from '../src/nodes/world-sim-precheck';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { buildDraftWriterVars } from '../src/nodes/chapter-nodes';
import { hasValidRequiredToolArgs } from '../src/nodes/writer-node';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { ToolContext } from '../src/types';

registerBuiltinTools();

function makeRun(artifacts: Record<string, unknown>, projectPath = '/test/wave6'): RunSnapshot {
  return {
    runId: 'run-wave6',
    status: 'running',
    currentNodeId: null,
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

function makeBoundedAuthorReadContext(
  targetEpisodeId: string,
  orderedEpisodeIds: string[],
): NativeReadContext {
  const targetOrdinal = Math.max(0, orderedEpisodeIds.indexOf(targetEpisodeId));
  return {
    version: 1,
    workId: 'w-wave6',
    sessionId: 'sess-wave6',
    originalRequestId: 'req-wave6',
    contextSha256: 'a'.repeat(64),
    h: { kind: 'chapter-bounded', targetEpisodeId, targetOrdinal },
    t: { kind: 'ordinal-bound', point: targetOrdinal },
    pov: { kind: 'author' },
    target: { episodeId: targetEpisodeId, targetOrdinal },
    presentationOrder: { orderedEpisodeIds },
  } as unknown as NativeReadContext;
}

describe('Wave 6 Step 2: 6 大统一只读检索门面大聚合', () => {
  const executeMock = vi.fn<ExecuteToolFn>();
  let ctx: ToolContext;

  beforeEach(() => {
    executeMock.mockReset();
    executeMock.mockImplementation(async (toolId, params, forwardCtx) => {
      if (toolId === 'material_library_read') {
        return { title: toolId, output: '', metadata: { ok: true, count: 0 } };
      }
      return {
        title: toolId,
        output: `[${toolId}] ok params=${JSON.stringify(params)}`,
        metadata: {
          ok: true,
          toolId,
          params,
          hasReadContext: Boolean(forwardCtx.readContext),
          hasTurnRef: Boolean(forwardCtx.nativeTurnReference),
          researchArchiveRead: {
            version: 1,
            toolId,
            paramsSha256: 'b'.repeat(64),
            responseSha256: 'c'.repeat(64),
          },
          ...(toolId === 'query_chapter_summary'
            ? {
                summaries: [
                  {
                    episodeId: 'ep-1',
                    chapterId: 'ch-1',
                    title: '第一章',
                    synopsis: '主角夜入北境。',
                  },
                ],
              }
            : {}),
        },
      };
    });
    setExecuteToolFn(executeMock);
    ctx = {
      sessionId: 'sess-1',
      projectPath: '/proj/wave6',
      abort: new AbortController().signal,
      readContext: makeBoundedAuthorReadContext('ep-2', ['ep-1', 'ep-2', 'ep-3']),
      nativeTurnReference: { sessionId: 'sess-1', originalRequestId: 'orig-1' },
    };
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
    vi.clearAllMocks();
  });

  it('6 大门面与全部 33 个底层只读工具共同注册、显式 classifyTool="read"、入 BRIDGE_TOOL_FACE 与各白名单、不毒化档案', () => {
    const registeredIds = new Set(registry.all().map((t) => t.id));
    for (const id of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(registeredIds.has(id)).toBe(true);
      expect(classifyTool(id)).toBe('read');
      expect(BRIDGE_TOOL_FACE).toContain(id);
      expect(ARCHIVE_SUPPLEMENTAL_READONLY_TOOLS.has(id)).toBe(true);
      expect(STORY_PLANNER_ALLOWED_TOOLS).toContain(id);
      expect(EPISODE_PLANNER_ALLOWED_TOOLS).toContain(id);
      expect(RESEARCHER_ALLOWED_TOOLS).toContain(id);
      expect(REVISION_OPTIMIZER_ALLOWED_TOOLS).toContain(id);
    }

    // W3A Phase 1: 原 38 个旧版零散只读工具已硬退役出公开 registry.all()，仅留内部委托层供门面/链节点调用
    const retiredDelegateIds = new Set(registry.retiredDelegateIds());
    const legacyReadonly = [
      'query_story',
      'catalog_entries',
      'get_entry',
      'query_relations',
      'query_mentions',
      'memory_query',
      'chapter_list',
      'query_chapter_summary',
      'chapter_read',
      'query_world_slice',
      'query_world_state',
      'build_world_snapshot',
      'find_world_refs',
      'query_cognition',
      'query_cognition_graph',
      'info_release_map_read',
      'diagnose_impacts',
      'outline_read',
      'scene_graph_read',
      'query_promise',
      'query_arc',
      'query_arc_summary',
      'emotion_curve_read',
      'growth_curve_read',
      'pacing_curve_read',
      'feedback_ledger_read',
      'atlas_capabilities',
      'atlas_read',
      'atlas_scene_readback',
      'atlas_route',
      'atlas_check',
      'query_craft',
      'craft_terms_read',
      'decon_canon_read',
    ];
    for (const oldId of legacyReadonly) {
      expect(
        registeredIds.has(oldId),
        `retired legacy tool ${oldId} must NOT appear in public registry.all()`,
      ).toBe(false);
      expect(
        retiredDelegateIds.has(oldId),
        `retired legacy tool ${oldId} remains internal delegate`,
      ).toBe(true);
    }

    // 档案非毒化：chapter-bounded 下 6 门面合法调用均不误触发 unqualified，仅越界计划开关才触发
    const bounded = { h: { kind: 'chapter-bounded' } };
    expect(
      isUnqualifiedArchiveSourceCall('recall_story', { mode: 'search', query: 'x' }, bounded),
    ).toBe(false);
    expect(
      isUnqualifiedArchiveSourceCall(
        'read_chapters',
        { mode: 'full_text', chapterId: 'ch-1' },
        bounded,
      ),
    ).toBe(false);
    expect(isUnqualifiedArchiveSourceCall('inspect_world', { mode: 'bundle' }, bounded)).toBe(
      false,
    );
    expect(isUnqualifiedArchiveSourceCall('inspect_plot', { mode: 'scene_graph' }, bounded)).toBe(
      false,
    );
    expect(
      isUnqualifiedArchiveSourceCall('inspect_atlas', { mode: 'scene_readback' }, bounded),
    ).toBe(false);
    expect(
      isUnqualifiedArchiveSourceCall('search_craft', { mode: 'all', query: '节奏' }, bounded),
    ).toBe(false);
    expect(
      isUnqualifiedArchiveSourceCall(
        'inspect_plot',
        { mode: 'scene_graph', authorPlans: true },
        bounded,
      ),
    ).toBe(true);
    expect(
      isUnqualifiedArchiveSourceCall(
        'inspect_atlas',
        { mode: 'read', view: { includePlans: true } },
        bounded,
      ),
    ).toBe(true);
    expect(
      isUnqualifiedArchiveSourceCall(
        'read_chapters',
        { mode: 'full_text' },
        { h: { kind: 'whole-book-author-plan' } },
      ),
    ).toBe(true);
  });

  it('recall_story 所有 mode（search/expand/catalog/entry/relations/mentions/memory）委托并透传凭证', async () => {
    const tool = registry.get('recall_story')!;
    const handle = {
      version: 1 as const,
      projectId: 'p1',
      workId: 'w1',
      sourceKind: 'chapter' as const,
      sourceId: 'ch-1',
      entryId: 'e-1',
      sourceRevision: '1',
      contextSha256: 'a'.repeat(64),
      presentationOrderSha256: 'b'.repeat(64),
      charStart: 0,
      charEnd: 20,
      spanSha256: 'c'.repeat(64),
    };

    const rSearch = await tool.execute(
      { mode: 'search', query: '密信', k: 5, entryType: 'prop' },
      ctx,
    );
    expect(rSearch.metadata?.delegatedToolId).toBe('query_story');
    expect(rSearch.metadata?.researchArchiveRead).toBeDefined();
    expect(executeMock).toHaveBeenLastCalledWith(
      'query_story',
      expect.objectContaining({ action: 'search', query: '密信', k: 5, entry_type: 'prop' }),
      expect.objectContaining({
        readContext: ctx.readContext,
        nativeTurnReference: ctx.nativeTurnReference,
      }),
    );

    await tool.execute({ mode: 'expand', evidenceHandle: handle }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'query_story',
      expect.objectContaining({ action: 'expand', evidence_handle: handle }),
      expect.anything(),
    );

    await tool.execute({ mode: 'catalog', entryType: 'character', limit: 10 }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'catalog_entries',
      expect.objectContaining({ entry_type: 'character', limit: 10 }),
      expect.anything(),
    );

    await tool.execute({ mode: 'entry', entryId: 'char-1' }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'get_entry',
      expect.objectContaining({ entry_id: 'char-1' }),
      expect.anything(),
    );

    await tool.execute({ mode: 'relations', entryId: 'char-1', depth: 3 }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'query_relations',
      expect.objectContaining({ seed_entry_id: 'char-1', depth: 3 }),
      expect.anything(),
    );

    await tool.execute({ mode: 'mentions', episodeId: 'ep-1', mentionsView: 'ledger' }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'query_mentions',
      expect.objectContaining({ episode_id: 'ep-1', view: 'ledger' }),
      expect.anything(),
    );

    await tool.execute({ mode: 'memory', query: '禁忌' }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'memory_query',
      expect.objectContaining({ query: '禁忌' }),
      expect.anything(),
    );
  });

  it('read_chapters list/summaries/full_text（含默认完整正文与可选 offsetChar/limitChar 分段）', async () => {
    const tool = registry.get('read_chapters')!;
    await tool.execute({ mode: 'list' }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith('chapter_list', {}, expect.anything());

    await tool.execute({ mode: 'summaries', episodeIds: ['ep-1', 'ep-2'] }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'query_chapter_summary',
      { episodeIds: ['ep-1', 'ep-2'] },
      expect.anything(),
    );

    // 默认返回完整原文，不截断
    executeMock.mockResolvedValueOnce({
      title: 'chapter_read',
      output: '0123456789'.repeat(3),
      metadata: {
        ok: true,
        researchArchiveRead: {
          version: 1,
          toolId: 'chapter_read',
          paramsSha256: 'x',
          responseSha256: 'y',
        },
      },
    });
    const full = await tool.execute({ mode: 'full_text', chapterId: 'ch-1' }, ctx);
    expect(full.output).toBe('0123456789'.repeat(3));
    expect(full.metadata?.sliced).toBe(false);
    expect(full.metadata?.researchArchiveRead).toBeDefined();

    // 可选分段读取
    executeMock.mockResolvedValueOnce({
      title: 'chapter_read',
      output: 'ABCDEFGHIJ',
      metadata: { ok: true },
    });
    const sliced = await tool.execute(
      { mode: 'full_text', chapterId: 'ch-1', offsetChar: 2, limitChar: 4 },
      ctx,
    );
    expect(sliced.output).toContain('CDEF');
    expect(sliced.output).toContain('offsetChar=6');
    expect(sliced.metadata?.sliced).toBe(true);
  });

  it('inspect_world bundle（多角色 5 轴现态+认知）与全单域模式委托', async () => {
    const tool = registry.get('inspect_world')!;
    const bundle = await tool.execute(
      { mode: 'bundle', characterIds: ['c1', 'c2'], episodeId: 'ep-2' },
      ctx,
    );
    expect(bundle.metadata?.ok).toBe(true);
    const calledIds = executeMock.mock.calls.map((c) => c[0]);
    expect(calledIds).toContain('build_world_snapshot');
    expect(calledIds).toContain('query_cognition_graph');
    expect(calledIds).toContain('query_world_slice');
    expect(calledIds).toContain('query_world_state');
    expect(calledIds).toContain('query_cognition');
    expect(calledIds).toContain('info_release_map_read');

    for (const [mode, expectedTool, extraArgs] of [
      ['slice', 'query_world_slice', { subjectIds: ['c1'] }],
      ['state', 'query_world_state', { subjectId: 'c1' }],
      ['snapshot', 'build_world_snapshot', { projection: 'state' }],
      ['refs', 'find_world_refs', { subjectId: 'prop-1' }],
      ['cognition', 'query_cognition', { subjectId: 'c1' }],
      ['cognition_graph', 'query_cognition_graph', {}],
      ['info_release', 'info_release_map_read', { episodeId: 'ep-2' }],
    ] as const) {
      executeMock.mockClear();
      const res = await tool.execute({ mode, ...extraArgs }, ctx);
      expect(res.metadata?.delegatedToolId).toBe(expectedTool);
      expect(executeMock.mock.calls[0]?.[0]).toBe(expectedTool);
    }

    // diagnose_impacts 本地 defineTool 委托验证
    const origImpacts = registry.get('diagnose_impacts')!;
    const spyImpacts = vi.spyOn(origImpacts, 'execute').mockResolvedValueOnce({
      title: 'diagnose_impacts',
      output: '影响分析完毕',
      metadata: { ok: true },
    });
    const imp = await tool.execute({ mode: 'impacts' }, ctx);
    expect(spyImpacts).toHaveBeenCalledTimes(1);
    expect(imp.output).toContain('影响分析完毕');
    spyImpacts.mockRestore();
  });

  it('inspect_plot（默认 chapterTimeHorizon:true）、inspect_atlas 与 search_craft（三路对照）', async () => {
    const plotTool = registry.get('inspect_plot')!;
    await plotTool.execute({ mode: 'scene_graph' }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'scene_graph_read',
      { chapterTimeHorizon: true },
      expect.anything(),
    );

    for (const [mode, expectedTool, extra] of [
      ['outline', 'outline_read', {}],
      ['promise', 'query_promise', { episodeId: 'ep-2' }],
      ['arc', 'query_arc', { arcRef: 'vol-1' }],
      ['arc_summary', 'query_arc_summary', { arcRef: 'vol-1' }],
      ['emotion_curve', 'emotion_curve_read', { sceneId: 'sc-1' }],
      ['growth_curve', 'growth_curve_read', { characterId: 'c1' }],
      ['pacing_curve', 'pacing_curve_read', { refId: 'ep-2' }],
      ['feedback_ledger', 'feedback_ledger_read', { episodeId: 'ep-2' }],
    ] as const) {
      executeMock.mockClear();
      const res = await plotTool.execute({ mode, ...extra }, ctx);
      expect(res.metadata?.delegatedToolId).toBe(expectedTool);
    }

    const atlasTool = registry.get('inspect_atlas')!;
    await atlasTool.execute({ mode: 'capabilities' }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith('atlas_capabilities', {}, expect.anything());
    await atlasTool.execute({ mode: 'read', collection: 'objects' }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith(
      'atlas_read',
      { collection: 'objects' },
      expect.anything(),
    );
    await atlasTool.execute({ mode: 'scene_readback' }, ctx);
    expect(executeMock).toHaveBeenLastCalledWith('atlas_scene_readback', {}, expect.anything());
    await atlasTool.execute(
      { mode: 'route', fromObjectId: 'obj_a', toObjectId: 'obj_b', metric: 'duration' },
      ctx,
    );
    expect(executeMock).toHaveBeenLastCalledWith(
      'atlas_route',
      { input: { fromObjectId: 'obj_a', toObjectId: 'obj_b', metric: 'duration' } },
      expect.anything(),
    );
    await atlasTool.execute(
      {
        mode: 'check',
        checkInputJson: JSON.stringify({ kind: 'object-geometry', baseRevision: 1, changes: [] }),
      },
      ctx,
    );
    expect(executeMock).toHaveBeenLastCalledWith(
      'atlas_check',
      { input: { kind: 'object-geometry', baseRevision: 1, changes: [] } },
      expect.anything(),
    );

    executeMock.mockClear();
    const craftTool = registry.get('search_craft')!;
    const allRes = await craftTool.execute({ mode: 'all', query: '反转节奏' }, ctx);
    expect(allRes.output).toContain('手艺卡对照');
    expect(allRes.output).toContain('写作术语解释');
    expect(allRes.output).toContain('同人正史与拆书产物');
    expect(executeMock.mock.calls.map((c) => c[0]).sort()).toEqual([
      'craft_terms_read',
      'decon_canon_read',
      'query_craft',
    ]);
  });

  it('revision-optimizer-node 装配 6 只读统一工具并兼容多轮工具调用回环', async () => {
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'tc-1',
            name: 'recall_story',
            arguments: JSON.stringify({ mode: 'search', query: '性格设定' }),
          },
        ],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          change: { summary: '收紧心理描写' },
          lockedItems: [{ field: '核心性格', authority: 'hard', evidence: '别动性格' }],
          rationale: { source: 'user-directive', note: '审核发现' },
          provenance: {
            rawUserInstruction: '改紧一点',
            compilerNote: '查 recall_story 后锁定性格',
          },
        }),
        finishReason: 'stop',
      });

    const node = createRevisionOptimizerNode({ generate });
    const res = await node.run({
      run: makeRun({
        'draft.initial': { title: '第一章', text: '他站在门口犹豫了很久。', wordCount: 12 },
        'review.latest': {
          verdict: 'revise',
          dimensions: [
            {
              name: 'pacing',
              findings: [
                { severity: 'warn', quote: '犹豫了很久', location: '第1段', explanation: '拖沓' },
              ],
            },
          ],
        },
      }),
      requirement: '',
    });

    expect(generate).toHaveBeenCalledTimes(2);
    const offeredToolIds = generate.mock.calls[0]?.[2].map((t) => t.id) ?? [];
    for (const id of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(offeredToolIds).toContain(id);
    }
    expect(executeMock).toHaveBeenCalledWith(
      'query_story',
      expect.objectContaining({ query: '性格设定' }),
      expect.anything(),
    );
    expect(res.stateKey).toBe('revision_intent');
  });
});

describe('Wave 6 Step 2: 由上而下·全书多层 M:N 情节金字塔 + 缓存分层', () => {
  it('静态全书层（settings_context）包含 main_goal / turning_points / 分卷目录 / scene_graph.lines，且空模块零输出', () => {
    expect(buildStaticOverviewAnchorsSection({})).toBe('');
    expect(buildStaticOverviewAnchorsSection({ outlineV2: {}, sceneGraphLines: [] })).toBe('');

    const staticText = buildStaticOverviewAnchorsSection({
      outlineV2: {
        main_goal: '推翻暴政重建秩序',
        major_turning_points: [
          { type: 'core-anchor', label: '王都夜变', description: '主角势力被迫转入地下' },
        ],
        phases: [
          {
            id: 'v1',
            title: '第一卷·潜龙',
            goal: '立足北境',
            antagonist: '镇北侯',
            climax: '雪夜破关',
          },
          {
            id: 'v2',
            title: '第二卷·风云',
            goal: '合纵连横',
            antagonist: '内阁派',
            climax: '朝堂对峙',
          },
        ],
      },
      sceneGraphLines: [
        {
          id: 'l1',
          name: '北境复仇线',
          topology_role: 'converging',
          mice_type: '事件',
          is_main_thread: true,
        },
        { id: 'l2', name: '古镜秘闻线', topology_role: 'parallel-worldview', mice_type: '世界' },
      ],
    });
    expect(staticText).toContain('推翻暴政重建秩序');
    expect(staticText).toContain('王都夜变');
    expect(staticText).toContain('第一卷·潜龙 | 立足北境 | 镇北侯 | 雪夜破关');
    expect(staticText).toContain('第二卷·风云 | 合纵连横 | 内阁派 | 朝堂对峙');
    expect(staticText).toContain('北境复仇线');
    expect(staticText).toContain('古镜秘闻线');
  });

  it('动态单章层：>25 集卷目录折叠远端（保留卷首+前5+当前+后5+卷末）、<=25 全量、始终钉死【结构禁抢令 & 角色认知隔离令】', () => {
    const makeEps = (count: number): EpisodeOutline[] =>
      Array.from({ length: count }, (_, i) => ({
        id: `ep-${i + 1}`,
        index: i,
        title: `第${i + 1}集`,
        core_event: `事件${i + 1}`,
        phase_ref: 'vol-long',
      }));

    // <= 25 集全量输出
    const eps25 = makeEps(25);
    const fullDir = buildEpisodeAnchorsSection({
      episodes: [eps25[10]!],
      allEpisodes: eps25,
      outlinePhases: [
        { id: 'vol-long', title: '长卷', goal: 'G', antagonist: 'A', climax: 'C', hook: 'H' },
      ],
      targetOrdinal: 10,
      totalEpisodes: 25,
    })!;
    expect(fullDir).toContain('第1集');
    expect(fullDir).toContain('第25集');
    expect(fullDir).not.toContain('已折叠');
    expect(fullDir).toContain(STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE);

    // > 25 集（32 集，当前第 16 集）：保留 ep1 + [11..21] + ep32，折叠 2..10 和 22..31
    const eps32 = makeEps(32);
    const collapsedDir = buildEpisodeAnchorsSection({
      episodes: [eps32[15]!], // 1-based #16
      allEpisodes: eps32,
      outlinePhases: [
        {
          id: 'vol-long',
          title: '长卷',
          goal: '破围',
          antagonist: '强敌',
          climax: '决战',
          hook: '悬念',
        },
      ],
      targetOrdinal: 15,
      totalEpisodes: 32,
    })!;
    expect(collapsedDir).toContain('第1集');
    expect(collapsedDir).toContain('第11集');
    expect(collapsedDir).toContain('★当前] 第16集');
    expect(collapsedDir).toContain('第21集');
    expect(collapsedDir).toContain('第32集');
    expect(collapsedDir).toContain('已折叠第 2~10 集');
    expect(collapsedDir).toContain('已折叠第 22~31 集');
    expect(collapsedDir).toContain('破围');
    expect(collapsedDir).toContain(STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE);
  });

  it('brief-compiler-node + buildDraftWriterVars：M:N 合章(1..M 集) + 跨章长场 synopsis 衔接 + 有界 author 过滤 + settings_context 跨章零抖动', async () => {
    const episodeOutlines: EpisodeOutline[] = [
      {
        id: 'ep-1',
        index: 0,
        title: '第1集·风起',
        summary: '伏兵四起，城门失守。',
        phase_ref: 'vol-1',
      },
      {
        id: 'ep-2',
        index: 1,
        title: '第2集·夜潜',
        summary: '潜入内城。',
        core_event: '盗取密信',
        hook: '守卫推门而入',
        phase_ref: 'vol-1',
        character_progressions: [{ characterId: 'c-hero', from: '谨慎', to: '决断' }],
      },
      {
        id: 'ep-3',
        index: 2,
        title: '第3集·反杀',
        summary: '趁乱撤离。',
        core_event: '截杀暗桩',
        hook: '黑衣人留下一枚玉佩',
        phase_ref: 'vol-1',
      },
    ];
    const sceneGraph: SceneGraph = {
      narrativeTime: undefined,
      nodes: [
        {
          id: 'sc-span',
          title: '城门长夜',
          summary: '跨两章的长线潜伏与接敌戏。',
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          presentationSpans: [
            { episodeId: 'ep-1', pos: 0 },
            { episodeId: 'ep-2', pos: 0 },
          ],
          role: 'secondary-anchor',
          lineTags: ['l-main'],
          assetRefs: ['c-hero'],
        },
        {
          id: 'sc-ep3',
          title: '巷战反杀',
          summary: '密信得手后反杀追兵。',
          episodeId: 'ep-3',
          storyTime: 2,
          presentationOrder: { chapter: 1, pos: 1 },
          role: 'normal',
          lineTags: ['l-sub'],
          assetRefs: ['c-hero'],
        },
      ],
      edges: [],
      lines: [
        { id: 'l-main', name: '复仇主线', topology_role: 'converging' },
        { id: 'l-sub', name: '暗桩支线', topology_role: 'converging' },
      ],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };

    const assetCards = [
      {
        id: 'c-hero',
        type: 'character',
        name: '林夜',
        tier: 'core',
        visibility: 'hidden',
        firstAppearance: 'ep-1',
        secrets: { surface: '落魄世家子弟', truth: '真实身份为前朝遗孤' },
      },
      {
        id: 'c-future',
        type: 'character',
        name: '终局使者',
        tier: 'core',
        visibility: 'future',
        firstAppearance: 'ep-99',
        secrets: { truth: '大结局才现身' },
      },
    ];

    const staticSettings = buildStaticOverviewAnchorsSection({
      outlineV2: {
        main_goal: '复国与自救',
        phases: [
          {
            id: 'vol-1',
            title: '第一卷',
            goal: '北境立脚',
            antagonist: '镇北军',
            climax: '破城',
            hook: '新线索',
          },
        ],
      },
      sceneGraphLines: sceneGraph.lines,
    });

    const readContext = makeBoundedAuthorReadContext('ep-2', ['ep-1', 'ep-2', 'ep-3']);
    const run = makeRun({
      settings_context: staticSettings,
      scene_graph: sceneGraph,
      episode_outlines: episodeOutlines,
      outline_phases: [
        {
          id: 'vol-1',
          title: '第一卷',
          goal: '北境立脚',
          antagonist: '镇北军',
          climax: '破城',
          hook: '新线索',
        },
      ],
      asset_cards: assetCards,
      novel_chapters: [
        {
          id: 'ch-1',
          title: '第一章·风起',
          sort_order: 0,
          episodeRefs: ['ep-1'],
          summary: '林夜于风雪中潜入外城，夺下门令。',
        },
        {
          id: 'ch-merged',
          title: '第二章·合集',
          sort_order: 1,
          episodeRefs: ['ep-2', 'ep-3'],
          sceneSpanBindings: [{ sceneId: 'sc-span', spanPos: 0, spanRole: 'close' }],
        },
      ],
      chapter_brief_input: {
        chapterId: 'ch-merged',
        episodeId: 'ep-2',
        brief: { goal: '夺取密信并撤离' },
      },
      read_context: { status: 'qualified', context: readContext },
    });

    const compiler = createBriefCompilerNode();
    const res = await compiler.run({ run, requirement: 'ep-2' });
    expect(res.stateKey).toBe('chapter_brief');

    const brief = res.artifact as Record<string, unknown>;
    const plotPoints = brief.plotPoints as Array<{
      sceneId: string;
      title?: string;
      spanRole?: string;
    }>;
    // ep-2 + ep-3 均被装配进 plotPoints
    expect(plotPoints.map((p) => p.sceneId)).toEqual(['sc-span', 'sc-ep3']);
    expect(plotPoints[0]?.title).toBe('城门长夜');
    expect(plotPoints[0]?.spanRole).toBe('close');

    const anchors =
      ((brief.preloadedSections as Record<string, unknown>)?.episodeAnchors as string) ?? '';
    expect(anchors).toContain('M:N 合章，共 2 条');
    expect(anchors).toContain('第2集·夜潜');
    expect(anchors).toContain('第3集·反杀');
    expect(anchors).toContain('复仇主线、暗桩支线');
    expect(anchors).toContain('跨章长场前序衔接锚');
    expect(anchors).toContain('林夜于风雪中潜入外城，夺下门令。');
    expect(anchors).toContain('真实身份为前朝遗孤'); // 有界 author 保留已出场卡作者秘密
    expect(anchors).not.toContain('终局使者'); // > targetOrdinal 未来卡被严格过滤
    expect(anchors).toContain(STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE);

    // 验证 buildDraftWriterVars 输出 storyPlan（含 title/summary/spanRole）且 projectContext 跨章恒定
    const vars = buildDraftWriterVars({
      ...run,
      artifacts: { ...run.artifacts, chapter_brief: brief },
    });
    expect(vars.projectContext).toContain(staticSettings);
    expect(vars.storyPlan).toContain('城门长夜');
    expect(vars.storyPlan).toContain('密信得手后反杀追兵。');
    expect(vars.storyPlan).toContain('spanRole: close');

    const resCh1 = await compiler.run({
      run: {
        ...run,
        artifacts: {
          ...run.artifacts,
          chapter_brief_input: {
            chapterId: 'ch-1',
            episodeId: 'ep-1',
            brief: { goal: '开篇风雪立局' },
          },
          read_context: {
            status: 'qualified',
            context: makeBoundedAuthorReadContext('ep-1', ['ep-1', 'ep-2', 'ep-3']),
          },
        },
      },
      requirement: 'ep-1',
    });
    const varsCh1 = buildDraftWriterVars({
      ...run,
      artifacts: {
        ...run.artifacts,
        chapter_brief_input: {
          chapterId: 'ch-1',
          episodeId: 'ep-1',
          brief: { goal: '开篇风雪立局' },
        },
        chapter_brief: resCh1.artifact,
      },
    });
    expect(vars.projectContext).toBe(varsCh1.projectContext);
    expect(vars.chapterTask).not.toBe(varsCh1.chapterTask);
  });

  it('Defect #3 / #8 回归：delegatedToolIds + nativeChapterSourceRead 处置保留 + 归档非毒化 + params.query/abort 传播', async () => {
    const calls: Array<{ toolId: string; params: Record<string, unknown> }> = [];
    const fakeDescriptor = {
      version: 1 as const,
      chapterId: 'ch-1',
      relativePath: 'chapters/ch-1.md',
      sha256: 'a'.repeat(64),
    };
    const executeMock = vi.fn<ExecuteToolFn>(async (toolId, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      calls.push({ toolId, params: p });
      if (toolId === 'chapter_read') {
        return {
          title: 'chapter_read',
          output: `正文内容(${String(p.chapterId)})`,
          metadata: {
            ok: true,
            nativeChapterSourceRead: { ...fakeDescriptor, chapterId: String(p.chapterId) },
          },
        };
      }
      return {
        title: toolId,
        output: `ok:${toolId}:${String(p.query ?? '')}`,
        metadata: { ok: true },
      };
    });
    setExecuteToolFn(executeMock);
    const baseCtx: ToolContext = {
      sessionId: 'sess-w6',
      projectPath: '/test/proj',
      abort: new AbortController().signal,
      readContext: makeBoundedAuthorReadContext('ep-2', ['ep-1', 'ep-2', 'ep-3']),
      nativeTurnReference: { originalRequestId: 'req-w6' },
    };
    try {
      // Defect #8: params.params.query 不被空串覆盖
      const searchTool = registry.get('recall_story')!;
      const searchRes = await searchTool.execute(
        searchTool.parameters.parse({ mode: 'search', params: { query: '暗桩密信' } }),
        baseCtx,
      );
      expect(calls.find((c) => c.toolId === 'query_story')?.params.query).toBe('暗桩密信');
      expect(searchRes.metadata?.delegatedToolIds).toEqual(['query_story']);

      const craftTool = registry.get('search_craft')!;
      const craftRes = await craftTool.execute(
        craftTool.parameters.parse({ mode: 'craft', params: { query: '先抑后扬' } }),
        baseCtx,
      );
      expect(calls.find((c) => c.toolId === 'query_craft')?.params.query).toBe('先抑后扬');
      expect(craftRes.metadata?.delegatedToolIds).toEqual(['query_craft']);

      // Defect #8: abort 信号非 AbortError 也立即经 throwIfAborted 传播
      const abortCtrl = new AbortController();
      setExecuteToolFn(async () => {
        abortCtrl.abort('cancelled-by-user');
        throw new Error('plain-error-after-abort');
      });
      await expect(
        searchTool.execute(searchTool.parameters.parse({ mode: 'search', query: 'x' }), {
          ...baseCtx,
          abort: abortCtrl.signal,
        }),
      ).rejects.toBe('cancelled-by-user');
      setExecuteToolFn(executeMock);

      // Defect #3: gateway executeGrantedTool 对 read_chapters(full_text) 保留 native-chapter-source-read 处置
      const readTool = registry.get('read_chapters')!;
      const fullTextParams = readTool.parameters.parse({ mode: 'full_text', chapterId: 'ch-1' });
      const paramsHash = createHash('sha256')
        .update(canonicalJsonString(fullTextParams), 'utf8')
        .digest('hex');
      const granted = await executeGrantedTool({
        tool: readTool,
        toolId: 'read_chapters',
        params: fullTextParams,
        origin: 'model',
        occurrenceKey: 'occ-read-chapters-1',
        ctx: {
          ...baseCtx,
          nativeOccurrence: {
            toolId: 'read_chapters',
            paramsHash,
            occurrenceKey: 'occ-read-chapters-1',
            manifestRevision: 'rev-1',
            operation: { projectPath: '/test/proj', sessionId: 's-1', originalRequestId: 'req-1' },
            assertCurrent: async () => undefined,
          },
        },
      });
      expect(granted.metadata?.delegatedToolIds).toEqual(['chapter_read']);
      expect(granted.metadata?.nativeLeafDisposition).toMatchObject({
        status: 'confirmed',
        evidence: {
          kind: 'native-chapter-source-read',
          toolId: 'read_chapters',
          read: fakeDescriptor,
        },
      });

      // Defect #3 + Residual-3b: observe + isUnprovedResearchArchiveTool 参数化校验，
      // 区分“不需归档证明的安全补读模式”与“需叶归档证明的门面模式”
      expect(isUnprovedResearchArchiveTool('search_craft', { mode: 'all' })).toBe(true);
      expect(isUnprovedResearchArchiveTool('search_craft', { mode: 'terms' })).toBe(false);
      expect(isUnprovedResearchArchiveTool('read_chapters', { mode: 'summaries' })).toBe(true);
      expect(isUnprovedResearchArchiveTool('read_chapters', { mode: 'full_text' })).toBe(false);
      expect(isUnprovedResearchArchiveTool('inspect_plot', { mode: 'bundle' })).toBe(true);
      expect(isUnprovedResearchArchiveTool('inspect_plot', { mode: 'arc' })).toBe(true);
      expect(isUnprovedResearchArchiveTool('inspect_plot', { mode: 'scene_graph' })).toBe(false);

      expect(
        isUnqualifiedArchiveSourceCall(
          'read_chapters',
          { mode: 'summaries' },
          { h: { kind: 'public' } },
        ),
      ).toBe(false);
      expect(
        isUnqualifiedArchiveSourceCall(
          'inspect_plot',
          { mode: 'promise' },
          { h: { kind: 'public' } },
        ),
      ).toBe(false);
      expect(
        isUnqualifiedArchiveSourceCall('search_craft', { mode: 'all' }, { h: { kind: 'public' } }),
      ).toBe(false);

      const capSafe = createResearchArchiveDependencyCapture({ h: { kind: 'public' } });
      capSafe.begin();
      capSafe.beginPhase('research', {});
      capSafe.observe('search_craft', { mode: 'terms' });
      capSafe.observe('inspect_plot', { mode: 'emotion_curve' });
      capSafe.observe('recall_story', { mode: 'memory' });
      capSafe.observe('inspect_world', { mode: 'snapshot' });
      capSafe.completePhase({
        entries: [],
        issues: [],
        execution_plan: [],
        deviations: [],
        plan: 'ok',
      });
      expect(() => capSafe.domainCompletion('research')).not.toThrow();

      const capMissingFacadeDelivery = createResearchArchiveDependencyCapture({
        h: { kind: 'public' },
      });
      capMissingFacadeDelivery.begin();
      capMissingFacadeDelivery.beginPhase('research', {});
      capMissingFacadeDelivery.observe('read_chapters', { mode: 'summaries' });
      capMissingFacadeDelivery.completePhase({
        entries: [],
        issues: [],
        execution_plan: [],
        deviations: [],
        plan: 'missing',
      });
      expect(() => capMissingFacadeDelivery.domainCompletion('research')).toThrow(
        'research-archive-dependency-closure-unavailable',
      );

      const capUnsafe = createResearchArchiveDependencyCapture({ h: { kind: 'public' } });
      capUnsafe.begin();
      capUnsafe.beginPhase('research', {});
      capUnsafe.observe('read_chapters', { mode: 'full_text' });
      capUnsafe.completePhase({
        entries: [],
        issues: [],
        execution_plan: [],
        deviations: [],
        plan: 'bad',
      });
      expect(() => capUnsafe.domainCompletion('research')).toThrow(
        'research-archive-dependency-closure-unavailable',
      );
    } finally {
      setExecuteToolFn(undefined);
    }
  });

  it('Defect #4 回归：write-chapter 生产入口读取 outline_v2 + scene_graph.lines 注入 settings_context 金字塔静层', async () => {
    const tmpProj = mkdtempSync(path.join(os.tmpdir(), 'closure-wave6-static-'));
    try {
      mkdirSync(tmpProj, { recursive: true });
      const doc = {
        meta: {
          id: 'proj-w6',
          name: '雪夜行',
          type: 'novel',
          version: 1,
          created_at: '2026-07-31T00:00:00Z',
          updated_at: '2026-07-31T00:00:00Z',
        },
        creative_brief: {
          genre: '古风权谋',
          tone: '冷峻权谋',
          rawRequirement: '流放世子十年潜伏北境复国雪冤',
          taboos: ['禁降智'],
          core_selling_point: '流放世子十年潜伏复国雪冤',
          creative_philosophy: { characterDesignSchools: ['classic_dramatic_web'] },
        },
        asset_cards: [
          {
            id: 'char-hero-w6',
            type: 'character',
            name: '顾沉舟',
            characterTier: 'S',
            summary: '流放北境十年的前朝遗孤，隐忍深谋',
            basics: { functionalRole: '主角', occupation: '前朝遗孤' },
            appearance: { visualSignature: '黑裘斗篷左眉旧疤' },
            personality: {
              coreTraits: ['隐忍算计', '护短'],
              surface: '冷淡寡言',
              innerTruth: '步步为营复仇者',
            },
            desireAndBottomline: {
              coreDesire: '复国雪冤',
              coreFear: '连累旧部',
              oocAnchors: ['绝不轻信权臣'],
            },
            voice: { speechStyle: '短句克制', behaviorStyle: '思考时轻叩剑柄' },
            background: { keyPastEvents: ['十年前宫变夜流放北境'] },
            abilities: { core: ['军情推演', '短刃近战'], cost: '旧伤逢寒发作' },
            narrative: { storyFunction: '第一主角', coreConflict: '孤身谋局对抗镇北侯阵营' },
            soulCraft: {
              readerHook: '以十年孤臣隐忍执棋换一次雪夜破关反杀',
              arcType: 'positive',
              beliefLieAndCage: '以为只有彻底隔绝温情才能护住旧部',
            },
            tags: ['主角'],
            relationships: [],
            sourceRefs: [],
            status: 'active',
          },
        ],
        outline_v2: {
          main_goal: '主角十年布局复国雪冤',
          central_conflict: '流放遗孤与镇北侯权臣阵营的复国雪冤生死博弈',
          major_turning_points: [
            { type: 'midpoint', label: '宫变夜叛逃', description: '旧主密信暴露导致孤立' },
          ],
          phases: [
            {
              id: 'vol-1',
              title: '第一卷·潜龙',
              goal: '在北境站稳脚跟',
              antagonist: '镇北侯',
              climax: '雪夜破关',
            },
          ],
        },
        scene_graph: {
          nodes: [
            {
              id: 'sc-1',
              episodeId: 'ep-1',
              storyTime: 1,
              presentationOrder: { chapter: 0, pos: 0 },
              title: '雪夜潜入北境关城',
              summary: '顾沉舟借暴雪掩护破关入城并截获密信',
              assetRefs: ['char-hero-w6'],
            },
          ],
          edges: [],
          lines: [
            {
              id: 'line-main',
              name: '复仇主线',
              topology_role: 'converging',
              is_main_thread: true,
            },
          ],
        },
        promise_registry: { promises: [], beats: [], version: 0 },
        episode_outlines: [
          {
            id: 'ep-1',
            index: 0,
            title: '第一章·落雪',
            phase_ref: 'vol-1',
            summary: '暴雪夜顾沉舟潜入北境关城截获密信',
            core_event: '雪夜入城反制巡卫并夺取旧主密信',
          },
        ],
      };
      mkdirSync(path.join(tmpProj, 'settings'), { recursive: true });
      writeFileSync(
        path.join(tmpProj, 'settings', 'writing-rules.json'),
        JSON.stringify({ bookDistributionProfile: 'public_serialized', styleConfirmed: true }),
        'utf8',
      );
      writeFileSync(
        path.join(tmpProj, 'settings', 'style.md'),
        '# 文风\n冷峻克制古风权谋。\n',
        'utf8',
      );
      writeFileSync(path.join(tmpProj, 'project.yaml'), JSON.stringify(doc), 'utf8');

      const runChapterChain = vi.fn().mockResolvedValue({
        status: 'completed',
        routeDecision: { decision: 'accept_as_truth', reason: 'ok' },
        reviewVerdict: 'pass',
        draftTitle: '第一章',
        draftWordCount: 1500,
        errors: [],
        chapter_accept: {
          chapterId: 'ch-1',
          candidate: { title: '第一章', content: '正文', wordCount: 1500 },
          runId: 'r1',
        },
      });
      const writeTool = await fixtureChapterTool();
      await writeTool.execute(
        { episodeId: 'ep-1', chapterBrief: { goal: '雪夜入城' } },
        {
          sessionId: 'sess-w6',
          projectPath: tmpProj,
          abort: new AbortController().signal,
          nativeTurnReference: { originalRequestId: 'req-w6' },
          skillExecutor: {
            runChapterChain,
            runSubagent: vi.fn(),
            executeSkillByName: vi.fn(),
            observeNativeChapterWorldSource: async () => ({ state: 'absent' }),
            resolveNativeReadContext: async () => ({
              status: 'qualified',
              context: {
                ...makeBoundedAuthorReadContext('ep-1', ['ep-1']),
                t: { kind: 'unknown' },
              } as unknown as NativeReadContext,
            }),
          },
        },
      );
      expect(runChapterChain).toHaveBeenCalledTimes(1);
      const artifacts = runChapterChain.mock.calls[0]![1] as Record<string, unknown>;
      const settingsText = String(artifacts['settings_context'] ?? '');
      expect(settingsText).toContain('主角十年布局复国雪冤');
      expect(settingsText).toContain('宫变夜叛逃');
      expect(settingsText).toContain('第一卷·潜龙 | 在北境站稳脚跟 | 镇北侯 | 雪夜破关');
      expect(settingsText).toContain('复仇主线 [converging · 主线]');
    } finally {
      rmBestEffort(tmpProj);
    }
  });

  it('Residual-3b 回归：6 门面归档预期判定、delegatedArchiveProofs 透传、Agent 侧 observe/produce/record/snapshot 闭环与防篡改', async () => {
    // 1. Archive-proof expectation aligns with schema defaults & supplemental modes across all 6 facades.
    expect(isArchiveProofExpectedForFacade('recall_story', undefined)).toBe(true);
    expect(isArchiveProofExpectedForFacade('recall_story', { mode: 'search', query: 'x' })).toBe(
      true,
    );
    expect(isArchiveProofExpectedForFacade('recall_story', { mode: 'memory', query: 'x' })).toBe(
      false,
    );
    expect(isArchiveProofExpectedForFacade('read_chapters', { chapterId: 'ch-1' })).toBe(false);
    expect(
      isArchiveProofExpectedForFacade('read_chapters', { mode: 'full_text', chapterId: 'ch-1' }),
    ).toBe(false);
    expect(isArchiveProofExpectedForFacade('read_chapters', { mode: 'list' })).toBe(false);
    expect(isArchiveProofExpectedForFacade('read_chapters', { mode: 'summaries' })).toBe(true);
    expect(isArchiveProofExpectedForFacade('inspect_world', undefined)).toBe(true);
    expect(
      isArchiveProofExpectedForFacade('inspect_world', { mode: 'bundle', characterIds: ['c1'] }),
    ).toBe(true);
    expect(isArchiveProofExpectedForFacade('inspect_world', { mode: 'snapshot' })).toBe(false);
    expect(
      isArchiveProofExpectedForFacade('inspect_world', { mode: 'cognition', subjectId: 'c1' }),
    ).toBe(false);
    expect(isArchiveProofExpectedForFacade('inspect_plot', { chapterTimeHorizon: true })).toBe(
      false,
    );
    expect(isArchiveProofExpectedForFacade('inspect_plot', { mode: 'scene_graph' })).toBe(false);
    expect(isArchiveProofExpectedForFacade('inspect_plot', { mode: 'promise' })).toBe(true);
    expect(isArchiveProofExpectedForFacade('inspect_plot', { mode: 'bundle' })).toBe(true);
    expect(isArchiveProofExpectedForFacade('inspect_atlas', { mode: 'read' })).toBe(false);
    expect(isArchiveProofExpectedForFacade('inspect_atlas', undefined)).toBe(false);
    expect(isArchiveProofExpectedForFacade('search_craft', { query: 'x' })).toBe(true);
    expect(isArchiveProofExpectedForFacade('search_craft', { mode: 'terms', query: 'x' })).toBe(
      false,
    );
    expect(isArchiveProofExpectedForFacade('search_craft', { mode: 'canon', query: 'x' })).toBe(
      false,
    );

    // 2. Standalone unified-retrieval emits delegatedArchiveProofs for both single delegation & multi-leaf bundles,
    //    and Agent capture completes cleanly with snapshot() containing strictly ARCHIVE_QUERY_TOOLS leaf deps.
    const cap = createResearchArchiveDependencyCapture(
      makeBoundedAuthorReadContext('ep-1', ['ep-1']),
    );
    cap.begin();
    cap.beginPhase('research', { episodeId: 'ep-1' });
    let leafCurrent = true;
    const assertLeafCurrent = () => {
      if (!leafCurrent) throw new Error('leaf-source-stale');
    };

    const makeLeafProof = (toolId: string, params: unknown, output: string) => ({
      version: 1 as const,
      toolId,
      recipe: 'test-leaf',
      paramsSha256: archiveReadHash(params),
      basisSha256: archiveReadHash(`${toolId}:basis`),
      responseSha256: archiveReadHash(output),
    });

    setExecuteToolFn((async (toolId, params) => {
      const output = `result:${toolId}:${JSON.stringify(params)}`;
      if (ARCHIVE_QUERY_TOOLS.has(toolId)) {
        const proof = makeLeafProof(toolId, params, output);
        const leafResult = {
          title: toolId,
          output,
          metadata: { ok: true, researchArchiveRead: proof },
        };
        cap.produce({ toolId, params, proof }, assertLeafCurrent, leafResult);
        return leafResult;
      }
      return { title: toolId, output, metadata: { ok: true } };
    }) as ExecuteToolFn);

    try {
      const baseCtx: ToolContext = {
        sessionId: 'sess-r3b',
        projectPath: '/test/proj',
        abort: new AbortController().signal,
        readContext: makeBoundedAuthorReadContext('ep-1', ['ep-1']),
        nativeTurnReference: { originalRequestId: 'req-r3b' },
      };
      const recallTool = registry.get('recall_story')!;
      const worldTool = registry.get('inspect_world')!;
      const readTool = registry.get('read_chapters')!;

      const recallRawArgs = { query: '城门密信' }; // omitted default mode='search'
      cap.observe('recall_story', recallRawArgs);
      const recallRes = await recallTool.execute(
        recallTool.parameters.parse(recallRawArgs),
        baseCtx,
      );
      expect(recallRes.metadata?.delegatedToolIds).toEqual(['query_story']);
      expect(Array.isArray(recallRes.metadata?.delegatedArchiveProofs)).toBe(true);
      expect(recallRes.metadata?.delegatedArchiveProofs).toHaveLength(1);

      // Verify raw-args dispatch binding works without Zod-default mismatch when Shell/agent looks up link.
      const adaptedResponse = {
        output: recallRes.output,
        metadata: recallRes.metadata,
        isError: false,
      };
      linkResearchArchiveDispatchResult('recall_story', recallRawArgs, recallRes, adaptedResponse);
      expect(researchArchiveDispatchSource('recall_story', recallRawArgs, adaptedResponse)).toBe(
        recallRes,
      );

      const worldRawArgs = { mode: 'bundle', characterIds: ['c1', 'c2'] };
      cap.observe('inspect_world', worldRawArgs);
      const worldRes = await worldTool.execute(worldTool.parameters.parse(worldRawArgs), baseCtx);
      // 1x cognition_graph + 1x world_slice + 2x world_state = 4 archive proofs (preserved even with duplicate query_world_state!)
      const worldProofs = worldRes.metadata?.delegatedArchiveProofs as Array<{ toolId: string }>;
      expect(Array.isArray(worldProofs)).toBe(true);
      expect(worldProofs.map((p) => p.toolId)).toEqual([
        'query_cognition_graph',
        'query_world_slice',
        'query_world_state',
        'query_world_state',
      ]);

      // Shell composite wrapper simulation on inspect_world(bundle)
      const compositeProof = {
        version: 1 as const,
        toolId: 'inspect_world',
        recipe: FACADE_COMPOSITE_ARCHIVE_RECIPE,
        paramsSha256: archiveReadHash(worldRawArgs),
        basisSha256: archiveReadHash(worldProofs),
        responseSha256: archiveReadHash(worldRes.output),
      };
      const compositeWorldRes = {
        ...worldRes,
        metadata: {
          ...worldRes.metadata,
          researchArchiveRead: compositeProof,
        },
      };
      cap.produce(
        { toolId: 'inspect_world', params: worldRawArgs, proof: compositeProof },
        assertLeafCurrent,
        compositeWorldRes,
      );

      // Safe supplemental facade call inside bounded scope requires no archive proof
      const readRawArgs = { mode: 'full_text', chapterId: 'ch-1' };
      cap.observe('read_chapters', readRawArgs);
      const readRes = await readTool.execute(readTool.parameters.parse(readRawArgs), baseCtx);

      cap.record([
        {
          id: 'assistant-1',
          role: 'assistant',
          content: '',
          createdAt: 1,
          toolCalls: [
            { id: 'c1', name: 'recall_story', arguments: JSON.stringify(recallRawArgs) },
            { id: 'c2', name: 'inspect_world', arguments: JSON.stringify(worldRawArgs) },
            { id: 'c3', name: 'read_chapters', arguments: JSON.stringify(readRawArgs) },
          ],
        },
        {
          id: 'tool-1',
          role: 'tool',
          content: '',
          createdAt: 2,
          toolResults: [
            {
              toolCallId: 'c1',
              toolName: 'recall_story',
              output: recallRes.output,
              metadata: recallRes.metadata,
            },
            {
              toolCallId: 'c2',
              toolName: 'inspect_world',
              output: compositeWorldRes.output,
              metadata: compositeWorldRes.metadata,
            },
            {
              toolCallId: 'c3',
              toolName: 'read_chapters',
              output: readRes.output,
              metadata: readRes.metadata,
            },
          ],
        },
      ]);

      const brief = {
        entries: [],
        issues: [],
        execution_plan: [],
        deviations: [],
        plan: 'verified facade reads',
      };
      cap.completePhase(brief);
      const completed = cap.domainCompletion('research')!;
      expect(completed.reads.length).toBeGreaterThanOrEqual(5);
      // Snapshot emits strictly ARCHIVE_QUERY_TOOLS leaves (compatible with qualifyResearchArchiveSource L469!)
      const snap = cap.snapshot();
      expect(snap.length).toBe(5);
      expect(snap.every((dep) => ARCHIVE_QUERY_TOOLS.has(dep.toolId))).toBe(true);
      expect(
        snap.some((dep) => dep.toolId === 'inspect_world' || dep.toolId === 'recall_story'),
      ).toBe(false);

      // Leaf staleness still fails closed via assertCurrent()
      leafCurrent = false;
      expect(() => cap.domainCompletion('research')).toThrow('leaf-source-stale');

      // 3. Anti-spoofing negative cases: forged delegatedArchiveProofs, tampered composite output, missing sub-read proof
      const capSpoof = createResearchArchiveDependencyCapture();
      capSpoof.begin();
      capSpoof.beginPhase('research', {});
      const forgedProof = makeLeafProof(
        'query_story',
        { action: 'search', query: 'forged' },
        'forged output',
      );
      capSpoof.observe('recall_story', { mode: 'search', query: 'forged' });
      capSpoof.record([
        {
          id: 'a-forged',
          role: 'assistant',
          content: '',
          createdAt: 1,
          toolCalls: [
            {
              id: 'f1',
              name: 'recall_story',
              arguments: JSON.stringify({ mode: 'search', query: 'forged' }),
            },
          ],
        },
        {
          id: 't-forged',
          role: 'tool',
          content: '',
          createdAt: 2,
          toolResults: [
            {
              toolCallId: 'f1',
              toolName: 'recall_story',
              output: 'forged output',
              metadata: {
                ok: true,
                facadeToolId: 'recall_story',
                mode: 'search',
                delegatedToolId: 'query_story',
                delegatedToolIds: ['query_story'],
                researchArchiveRead: forgedProof,
                delegatedArchiveProofs: [forgedProof],
              },
            },
          ],
        },
      ]);
      capSpoof.completePhase(brief);
      expect(() => capSpoof.domainCompletion('research')).toThrow(
        'research-archive-dependency-closure-unavailable',
      );

      // Missing proof for one of delegated ARCHIVE_QUERY_TOOLS in bundle must also poison closure
      const capPartialBundle = createResearchArchiveDependencyCapture();
      capPartialBundle.begin();
      capPartialBundle.beginPhase('research', {});
      const subOut = 'real slice out';
      const subProof = makeLeafProof('query_world_slice', { subjectIds: ['c1'] }, subOut);
      capPartialBundle.produce(
        { toolId: 'query_world_slice', params: { subjectIds: ['c1'] }, proof: subProof },
        () => undefined,
        {
          title: 'query_world_slice',
          output: subOut,
          metadata: { ok: true, researchArchiveRead: subProof },
        },
      );
      capPartialBundle.observe('inspect_world', { mode: 'bundle', characterIds: ['c1'] });
      capPartialBundle.record([
        {
          id: 'a-partial',
          role: 'assistant',
          content: '',
          createdAt: 1,
          toolCalls: [
            {
              id: 'p1',
              name: 'inspect_world',
              arguments: JSON.stringify({ mode: 'bundle', characterIds: ['c1'] }),
            },
          ],
        },
        {
          id: 't-partial',
          role: 'tool',
          content: '',
          createdAt: 2,
          toolResults: [
            {
              toolCallId: 'p1',
              toolName: 'inspect_world',
              output: '## snapshot\nok\n\n## slice\nreal slice out',
              metadata: {
                ok: true,
                facadeToolId: 'inspect_world',
                mode: 'bundle',
                // query_cognition_graph was delegated but produced no proof!
                delegatedToolIds: [
                  'build_world_snapshot',
                  'query_cognition_graph',
                  'query_world_slice',
                ],
                delegatedArchiveProofs: [subProof],
              },
            },
          ],
        },
      ]);
      capPartialBundle.completePhase(brief);
      expect(() => capPartialBundle.domainCompletion('research')).toThrow(
        'research-archive-dependency-closure-unavailable',
      );
    } finally {
      setExecuteToolFn(undefined);
    }
  });

  it('CR-wave6-3：closureStoryQuerySchema 补齐 action 与 evidence_handle 字段 describe 描述', () => {
    expect(closureStoryQuerySchema.shape.action.description).toBeTruthy();
    expect(closureStoryQuerySchema.shape.action.description).toContain('search');
    expect(closureStoryQuerySchema.shape.action.description).toContain('expand');
    expect(closureStoryQuerySchema.shape.evidence_handle.description).toBeTruthy();
  });

  it('CR-wave6-3：collectBundleMetadata 保留同工具多条 archiveProofs 数组与有序 subResults，inspect_world/inspect_atlas/read_chapters 透传与 M:N 切片完整', async () => {
    const tmpProj = mkdtempSync(path.join(os.tmpdir(), 'closure-wave6-retrieval-'));
    try {
      mkdirSync(tmpProj, { recursive: true });
      writeFileSync(
        path.join(tmpProj, 'project.yaml'),
        JSON.stringify({
          meta: {
            id: 'p-ret',
            name: 'ret',
            type: 'novel',
            version: 1,
            created_at: '2026-07-31T00:00:00Z',
            updated_at: '2026-07-31T00:00:00Z',
          },
          episode_outlines: [
            { id: 'ep-single', index: 0, title: '单集一' },
            { id: 'ep-multi', index: 1, title: '合章集' },
          ],
          novel: {
            chapters: [
              { id: 'ch-solo', title: '第一章', sort_order: 0, episodeRefs: ['ep-single'] },
              { id: 'ch-a', title: '第二章上', sort_order: 1, episodeRefs: ['ep-multi'] },
              { id: 'ch-b', title: '第二章下', sort_order: 2, episodeRefs: ['ep-multi'] },
            ],
          },
        }),
        'utf8',
      );

      const calls: Array<{ toolId: string; params: Record<string, unknown> }> = [];
      setExecuteToolFn(async (toolId, params) => {
        calls.push({ toolId, params });
        const subj =
          typeof params.subjectId === 'string'
            ? params.subjectId
            : typeof params.characterSubjectId === 'string'
              ? params.characterSubjectId
              : undefined;
        const chId = typeof params.chapterId === 'string' ? params.chapterId : undefined;
        return {
          title: toolId,
          output: toolId === 'chapter_read' ? `CH[${chId}]:0123456789ABCDEF` : `[${toolId}] ok`,
          metadata: {
            ok: true,
            toolId,
            ...(subj ? { subjectId: subj } : {}),
            ...(chId ? { chapterId: chId } : {}),
            researchArchiveRead: {
              version: 1,
              toolId,
              tag: subj ?? chId ?? 'root',
              paramsSha256: 'b'.repeat(64),
              responseSha256: 'c'.repeat(64),
            },
          },
        };
      });

      const localCtx: ToolContext = {
        sessionId: 'sess-wave6-retrieval',
        projectPath: tmpProj,
        abort: new AbortController().signal,
        readContext: makeBoundedAuthorReadContext('ep-multi', ['ep-single', 'ep-multi']),
        nativeTurnReference: {
          sessionId: 'sess-wave6-retrieval',
          originalRequestId: 'orig-wave6-ret',
        },
      };

      // 1. inspect_world(bundle)：extra 透传 + 同工具多条 archiveProofs 不覆盖 + subResults 按调用序
      const inspectWorld = registry.get('inspect_world')!;
      const bundleRes = await inspectWorld.execute(
        {
          mode: 'bundle',
          subjectIds: ['char-1', 'char-2'],
          params: { traceTag: 'bundle-extra-42' },
        },
        localCtx,
      );
      const bundleMeta = bundleRes.metadata as {
        researchArchiveReads: Record<string, Array<{ tag?: string }>>;
        delegatedArchiveProofs: unknown[];
        subResults: Array<{ toolId: string; callIndex: number; ok: boolean }>;
      };
      expect(bundleMeta.researchArchiveReads.query_world_state).toHaveLength(2);
      expect(bundleMeta.researchArchiveReads.query_world_state!.map((p) => p.tag)).toEqual([
        'char-1',
        'char-2',
      ]);
      expect(bundleMeta.researchArchiveReads.query_cognition).toHaveLength(2);
      expect(bundleMeta.researchArchiveReads.query_cognition!.map((p) => p.tag)).toEqual([
        'char-1',
        'char-2',
      ]);
      expect(bundleMeta.subResults.map((s) => [s.callIndex, s.toolId])).toEqual([
        [0, 'build_world_snapshot'],
        [1, 'query_cognition_graph'],
        [2, 'query_world_slice'],
        [3, 'query_world_state'],
        [4, 'query_cognition'],
        [5, 'query_world_state'],
        [6, 'query_cognition'],
        [7, 'query_world_tables'],
      ]);
      expect(bundleMeta.delegatedArchiveProofs).toHaveLength(8);
      for (const c of calls) {
        expect(c.params.traceTag).toBe('bundle-extra-42');
      }

      // 2. inspect_atlas(check)：回落 params.params.input
      calls.length = 0;
      const inspectAtlas = registry.get('inspect_atlas')!;
      const atlasRes = await inspectAtlas.execute(
        {
          mode: 'check',
          params: {
            input: { kind: 'object-geometry', baseRevision: 3, changes: [{ id: 'obj-1' }] },
          },
        },
        localCtx,
      );
      expect((atlasRes.metadata as { ok?: boolean }).ok).toBe(true);
      expect(calls[0]?.toolId).toBe('atlas_check');
      expect((calls[0]?.params.input as { baseRevision?: number }).baseRevision).toBe(3);

      // 3. read_chapters(full_text)：仅传 episodeId 时从 project.yaml 解析 1:N 章节并保留逐章切片元信息
      const readChapters = registry.get('read_chapters')!;
      const singleByEp = await readChapters.execute(
        { mode: 'full_text', episodeId: 'ep-single', offsetChar: 3, limitChar: 8 },
        localCtx,
      );
      const singleMeta = singleByEp.metadata as {
        chapterId?: string;
        resolvedFromEpisodeId?: string;
        sliced?: boolean;
        offsetChar?: number;
        limitChar?: number;
      };
      expect(singleMeta.chapterId).toBe('ch-solo');
      expect(singleMeta.resolvedFromEpisodeId).toBe('ep-single');
      expect(singleMeta.sliced).toBe(true);
      expect(singleMeta.offsetChar).toBe(3);
      expect(singleMeta.limitChar).toBe(8);
      expect(singleByEp.output).toContain('ch-solo]');
      expect(singleByEp.output).toContain('字符分段 3..11');

      const multiByEp = await readChapters.execute(
        { mode: 'full_text', episodeId: 'ep-multi', offsetChar: 0, limitChar: 10 },
        localCtx,
      );
      const multiMeta = multiByEp.metadata as {
        chapterIds?: string[];
        resolvedFromEpisodeId?: string;
        sliced?: boolean;
        offsetChar?: number;
        limitChar?: number;
        chapterSlices?: Array<{
          chapterId: string;
          ok: boolean;
          sliced: boolean;
          offsetChar?: number;
          limitChar?: number;
        }>;
      };
      expect(multiMeta.chapterIds).toEqual(['ch-a', 'ch-b']);
      expect(multiMeta.resolvedFromEpisodeId).toBe('ep-multi');
      expect(multiMeta.sliced).toBe(true);
      expect(multiMeta.chapterSlices).toHaveLength(2);
      expect(multiMeta.chapterSlices![0]).toMatchObject({
        chapterId: 'ch-a',
        ok: true,
        sliced: true,
        offsetChar: 0,
        limitChar: 10,
      });
      expect(multiMeta.chapterSlices![1]).toMatchObject({
        chapterId: 'ch-b',
        ok: true,
        sliced: true,
        offsetChar: 0,
        limitChar: 10,
      });
    } finally {
      setExecuteToolFn(undefined);
      rmBestEffort(tmpProj);
    }
  });

  it('CR-wave6-3：hasValidRequiredToolArgs 不再因门面分支提前 return true 放行非法共享字段或 view 参数', () => {
    // 非法共享字段应被拦截（各门面分支均需穿透到尾部校验）
    expect(
      hasValidRequiredToolArgs(
        'inspect_world',
        JSON.stringify({ mode: 'snapshot', episodeId: '   ' }),
      ),
    ).toBe(false);
    expect(
      hasValidRequiredToolArgs(
        'inspect_world',
        JSON.stringify({ mode: 'state', subjectId: 'c1', subjectIds: [] }),
      ),
    ).toBe(false);
    expect(
      hasValidRequiredToolArgs(
        'inspect_plot',
        JSON.stringify({ mode: 'emotion_curve', params: { sceneId: '' } }),
      ),
    ).toBe(false);
    expect(
      hasValidRequiredToolArgs('recall_story', JSON.stringify({ mode: 'search', attrs: [] })),
    ).toBe(false);
    expect(
      hasValidRequiredToolArgs('read_chapters', JSON.stringify({ mode: 'summaries', cursor: '' })),
    ).toBe(false);
    expect(
      hasValidRequiredToolArgs('search_craft', JSON.stringify({ query: '节奏', episodeId: '' })),
    ).toBe(false);
    expect(
      hasValidRequiredToolArgs(
        'inspect_atlas',
        JSON.stringify({ mode: 'scene_readback', view: { mapId: '' } }),
      ),
    ).toBe(false);
    expect(
      hasValidRequiredToolArgs(
        'inspect_atlas',
        JSON.stringify({ mode: 'scene_readback', params: { view: { objectIds: [] } } }),
      ),
    ).toBe(false);

    // 合法参数放行
    expect(
      hasValidRequiredToolArgs(
        'inspect_world',
        JSON.stringify({ mode: 'snapshot', episodeId: 'ep-1', subjectIds: ['c1'] }),
      ),
    ).toBe(true);
    expect(
      hasValidRequiredToolArgs(
        'inspect_atlas',
        JSON.stringify({ mode: 'scene_readback', view: { mapId: 'm1', objectIds: ['o1'] } }),
      ),
    ).toBe(true);
    expect(
      hasValidRequiredToolArgs(
        'inspect_atlas',
        JSON.stringify({ mode: 'check', params: { input: { kind: 'object-geometry' } } }),
      ),
    ).toBe(true);
  });

  it('CR-wave6-3：world-sim-precheck 覆盖多卷跨卷坐标、全挂载集成长弧曲线与 arc_ledger 进度摘要', () => {
    const ep1 = episodeOutlineSchema.parse({
      id: 'ep-1',
      index: 0,
      title: '第一卷终章',
      phase_ref: 'vol-1',
    });
    const ep2 = episodeOutlineSchema.parse({
      id: 'ep-2',
      index: 1,
      title: '第二卷启幕',
      phase_ref: 'vol-2',
    });
    const phases = [
      {
        id: 'vol-1',
        title: '潜龙卷',
        goal: '出山',
        antagonist: '旧敌',
        climax: '破阵',
        hook: '入京',
      },
      {
        id: 'vol-2',
        title: '风云卷',
        goal: '立朝',
        antagonist: '权臣',
        climax: '殿前对决',
        hook: '北伐',
      },
    ];
    const arcLedger = {
      beats: [
        {
          arcRef: 'vol-1',
          arcKind: 'volume',
          action: 'close',
          episodeId: 'ep-1',
          episodeIndex: 0,
          summary: '潜龙出渊闭环',
        },
        {
          arcRef: 'vol-2',
          arcKind: 'volume',
          action: 'advance',
          episodeId: 'ep-2',
          episodeIndex: 1,
          summary: '初入朝堂试锋',
        },
      ],
    };

    const staticText = buildStaticOverviewAnchorsSection({
      outlineV2: { main_goal: '定鼎天下', phases },
      arcLedger,
    });
    expect(staticText).toContain('全书故事弧账本进度摘要');
    expect(staticText).toContain('潜龙卷(vol-1)：已闭合');
    expect(staticText).toContain('风云卷(vol-2)：推进中');

    const epAnchors = buildEpisodeAnchorsSection({
      episodes: [ep1, ep2],
      allEpisodes: [ep1, ep2],
      outlinePhases: phases,
      targetOrdinal: 0,
      arcLedger,
    });
    expect(epAnchors).toContain('所属 第 1 卷');
    expect(epAnchors).toContain('跨卷辅坐标：第 2 卷');
    expect(epAnchors).toContain('跨卷辅卷档案（风云卷）');
    expect(epAnchors).toContain('本卷故事弧进度');

    const curves = buildCurvesPreloadSection({
      episodeIds: ['ep-1', 'ep-2'],
      episodes: [ep1, ep2],
      readContext: makeBoundedAuthorReadContext('ep-2', ['ep-1', 'ep-2']),
      chapterScenes: [
        sceneNodeSchema.parse({
          id: 'sc-2',
          episodeId: 'ep-2',
          storyTime: 2,
          presentationOrder: { chapter: 1, pos: 0 },
        }),
      ],
      growthCurves: [
        {
          character_id: 'char-sec',
          start_state: '冷漠旁观',
          turning_points: [{ turning_point: '夜雨托付', linked_episode_ids: ['ep-2'] }],
          regressions: [],
          linked_episode_ids: ['ep-2'],
        },
      ],
    });
    expect(curves).toContain('char-sec(初态=冷漠旁观 | 本章转折=夜雨托付)');
  });

  it('CR-wave6-3：write_chapter 向后兼容接收 episodeRefs / sceneIds / sceneSpanBindings / spanFilter 并注入 arc_registry', async () => {
    const tmpProj = mkdtempSync(path.join(os.tmpdir(), 'closure-wave6-mn-write-'));
    try {
      mkdirSync(tmpProj, { recursive: true });
      const doc = {
        meta: {
          id: 'proj-mn',
          name: '合章测试',
          type: 'novel',
          version: 1,
          created_at: '2026-07-31T00:00:00Z',
          updated_at: '2026-07-31T00:00:00Z',
        },
        creative_brief: {
          genre: '古风权谋',
          tone: '冷峻权谋',
          rawRequirement: '流亡皇子整合暗卫双线合章夺回兵权复国平乱',
          core_selling_point: '多线合章并进复国平乱',
          creative_philosophy: { characterDesignSchools: ['classic_dramatic_web'] },
        },
        asset_cards: [
          {
            id: 'char-hero-mn',
            type: 'character',
            name: '谢明昭',
            characterTier: 'S',
            summary: '执掌暗卫的流亡皇子',
            basics: { functionalRole: '主角', occupation: '流亡皇子' },
            appearance: { visualSignature: '青衣玄铁令' },
            personality: {
              coreTraits: ['果决', '深沉'],
              surface: '温和谦逊',
              innerTruth: '铁腕收编暗卫',
            },
            desireAndBottomline: {
              coreDesire: '夺回兵权复国平乱',
              coreFear: '暗卫全军覆没',
              oocAnchors: ['绝不抛弃同袍'],
            },
            voice: { speechStyle: '言简意赅', behaviorStyle: '临阵先看退路' },
            background: { keyPastEvents: ['藩镇兵变后隐姓埋名'] },
            abilities: { core: ['密令调度', '兵法奇袭'], cost: '身份暴露即遭合围' },
            narrative: { storyFunction: '第一主角', coreConflict: '流亡皇子对抗藩镇割据势力' },
            soulCraft: {
              readerHook: '隐姓埋名整合暗卫残部双线奇袭夺兵符',
              arcType: 'positive',
              beliefLieAndCage: '认定兵权高于一切盟誓直至孤军受困',
            },
            tags: ['主角'],
            relationships: [],
            sourceRefs: [],
            status: 'active',
          },
        ],
        outline_v2: {
          main_goal: '复国平乱',
          central_conflict: '流亡皇子与藩镇割据势力的兵权争夺',
          phases: [{ id: 'vol-1', title: '初卷', goal: '起势' }],
        },
        scene_graph: {
          nodes: [
            {
              id: 'sc-1',
              episodeId: 'ep-1',
              storyTime: 1,
              presentationOrder: { chapter: 0, pos: 0 },
              title: '暗卫集结',
              summary: '谢明昭在城外旧驿站秘密收编暗卫残部',
              assetRefs: ['char-hero-mn'],
            },
            {
              id: 'sc-2',
              episodeId: 'ep-2',
              storyTime: 2,
              presentationOrder: { chapter: 1, pos: 0 },
              title: '夜夺兵符',
              summary: '双线并进夜袭军库夺回半枚虎符',
              assetRefs: ['char-hero-mn'],
            },
            {
              id: 'sc-3',
              episodeId: 'ep-3',
              storyTime: 3,
              presentationOrder: { chapter: 2, pos: 0 },
              title: '破关立威',
              summary: '凭虎符接管北城防务',
              assetRefs: ['char-hero-mn'],
            },
          ],
          edges: [],
          lines: [
            { id: 'line-1', name: '主线', topology_role: 'converging', is_main_thread: true },
          ],
        },
        promise_registry: { promises: [], beats: [], version: 0 },
        episode_outlines: [
          {
            id: 'ep-1',
            index: 0,
            title: '第一集',
            phase_ref: 'vol-1',
            summary: '暗卫旧部在城外秘密集结',
            core_event: '谢明昭亮明身份整合暗卫残部',
          },
          {
            id: 'ep-2',
            index: 1,
            title: '第二集',
            phase_ref: 'vol-1',
            summary: '兵分两路夜袭军库夺取兵符',
            core_event: '双线合流夺回半枚虎符并掩盖踪迹',
          },
          {
            id: 'ep-3',
            index: 2,
            title: '第三集',
            phase_ref: 'vol-1',
            summary: '凭兵符接管北城防务立威',
            core_event: '接管城防并击退试探敌军',
          },
        ],
        arc_registry: {
          version: 1,
          updatedBy: 'agent',
          beats: [
            {
              id: 'b1',
              episodeId: 'ep-1',
              episodeIndex: 0,
              arcRef: 'vol-1',
              arcKind: 'volume',
              action: 'advance',
              note: '开篇埋线',
            },
            {
              id: 'b2',
              episodeId: 'ep-3',
              episodeIndex: 2,
              arcRef: 'vol-1',
              arcKind: 'volume',
              action: 'close',
              note: '未来闭合剧透',
            },
          ],
        },
      };
      mkdirSync(path.join(tmpProj, 'settings'), { recursive: true });
      writeFileSync(
        path.join(tmpProj, 'settings', 'writing-rules.json'),
        JSON.stringify({ bookDistributionProfile: 'public_serialized', styleConfirmed: true }),
        'utf8',
      );
      writeFileSync(
        path.join(tmpProj, 'settings', 'style.md'),
        '# 文风\n冷峻克制古风权谋。\n',
        'utf8',
      );
      writeFileSync(path.join(tmpProj, 'project.yaml'), JSON.stringify(doc), 'utf8');

      const runChapterChain = vi.fn().mockResolvedValue({
        status: 'completed',
        routeDecision: { decision: 'accept_as_truth', reason: 'ok' },
        reviewVerdict: 'pass',
        draftTitle: '合章',
        draftWordCount: 1800,
        errors: [],
        chapter_accept: {
          chapterId: 'ch-mn',
          candidate: { title: '合章', content: '正文', wordCount: 1800 },
          runId: 'r-mn',
        },
      });
      const writeTool = await fixtureChapterTool();
      await writeTool.execute(
        {
          episodeId: 'ep-1',
          episodeRefs: ['ep-1', 'ep-2'],
          chapterBrief: { goal: '合章并线' },
          sceneIds: ['sc-1', 'sc-2'],
          sceneSpanBindings: [
            { sceneId: 'sc-1', spanRole: 'start', spanPos: 0 },
            { sceneId: 'sc-2', spanRole: 'close', spanPos: 1 },
          ],
          spanFilter: { sceneIds: ['sc-1', 'sc-2'], spanRoles: ['close'] },
        },
        {
          sessionId: 'sess-mn',
          projectPath: tmpProj,
          abort: new AbortController().signal,
          nativeTurnReference: { originalRequestId: 'req-mn' },
          skillExecutor: {
            runChapterChain,
            runSubagent: vi.fn(),
            executeSkillByName: vi.fn(),
            observeNativeChapterWorldSource: async () => ({ state: 'absent' }),
            resolveNativeReadContext: async () => ({
              status: 'qualified',
              context: {
                ...makeBoundedAuthorReadContext('ep-2', ['ep-1', 'ep-2', 'ep-3']),
                t: { kind: 'unknown' },
              } as unknown as NativeReadContext,
            }),
          },
        },
      );

      expect(runChapterChain).toHaveBeenCalledTimes(1);
      const artifacts = runChapterChain.mock.calls[0]![1] as Record<string, unknown>;
      const briefInput = artifacts['chapter_brief_input'] as {
        episodeIds?: string[];
        sceneIds?: string[];
        sceneSpanBindings?: Array<{ sceneId: string; spanRole?: string }>;
        spanFilter?: unknown;
      };
      expect(briefInput.episodeIds).toEqual(['ep-1', 'ep-2']);
      expect(briefInput.sceneIds).toEqual(['sc-1', 'sc-2']);
      expect(briefInput.sceneSpanBindings).toHaveLength(2);
      expect(briefInput.spanFilter).toEqual({ sceneIds: ['sc-1', 'sc-2'], spanRoles: ['close'] });

      const plan = artifacts['writer_scene_plan'] as Array<{ id: string; spanRole?: string }>;
      expect(plan.map((d) => [d.id, d.spanRole])).toEqual([['sc-2', 'close']]);

      const scopedArc = artifacts['arc_registry'] as { beats: Array<{ id: string }> };
      expect(scopedArc.beats.map((b) => b.id)).toEqual(['b1']);
      expect(String(artifacts['settings_context'] ?? '')).toContain('全书故事弧账本进度摘要');
      expect(String(artifacts['settings_context'] ?? '')).toContain('推进中');
      expect(String(artifacts['settings_context'] ?? '')).not.toContain('已闭合');
      expect(String(artifacts['settings_context'] ?? '')).not.toContain('未来闭合剧透');
    } finally {
      rmBestEffort(tmpProj);
    }
  });
});
