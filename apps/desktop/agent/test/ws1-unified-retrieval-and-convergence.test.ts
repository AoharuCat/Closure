import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildNativeReadContext } from '@closure/shared-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  M2_CORE_READONLY_TOOL_IDS,
  M2_SPECIALIST_LOOP_ROLES,
  M2_STRICT_ONESHOT_ROLES,
  classifyM2RoleAccess,
} from '../src/agent/agentDefinitions';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import { DEFAULT_CLOSURE_PROMPT } from '../src/runtime/workflow/systemPrompt';
import { DEFAULT_CHAIN_CONSULTATION_LIMITS } from '../src/tool/chain-consultation-tools';
import { DEFAULT_COUNCIL_MAX_ROUNDS } from '../src/tool/dispatch-council';
import {
  DEFAULT_READONLY_SUBAGENT_MAX_ROUNDS,
  buildReadonlyEvidenceFallback,
  createReadonlyConvergenceGuard,
} from '../src/runtime/workflow/childAndBgRuntime';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { closeDb } from '../src/agent/persistence';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { ToolContext, ToolDefinition } from '../src/types';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

const SAMPLE_PROJECT_YAML = `
meta:
  id: work-ws1
  name: 霜铁王座
  genre: 奇幻悬疑
  theme: 权力与真相
  tone: 冷峻
  logline: 边境调查官追查失踪王室继承人
  synopsis: 寒冬降临，边境城邦暗流涌动。
creative_brief:
  genre_tags:
    - 西幻
    - 推理
  commitments:
    - type: 公平推理
      content: 所有线索在真相揭晓前公平呈现
world_setting:
  world_constitution:
    - 绝不出现无代价复活
    - 严禁现代热兵器
relationship_graph:
  nodes:
    - id: char-a
      label: 艾琳
    - id: char-b
      label: 凯恩
  edges:
    - from: char-a
      to: char-b
      type: alliance
      label: 调查搭档
      visibility: public
      description: 共同调查边境失踪案
episode_outlines:
  - id: ep-1
    index: 0
    title: 霜夜来客
    goal: 引出失踪谜团
  - id: ep-2
    index: 1
    title: 密室证词
    goal: 审讯守门人
novel:
  story_decisions:
    - id: dec-01
      status: decided
      summary: 凯恩隐藏王室血脉直至第二卷
      reason: 保留核心反转张力
      risk: 前期线索需克制
      source: workbench
`;

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'sess-ws1',
    projectPath: 'C:/fake-project',
    abort: new AbortController().signal,
    ...overrides,
  };
}

describe('WS-1: unified retrieval modes, source-changed transparency, zero ghost tools, prompt & convergence', () => {
  const remoteCalls: Array<{ toolId: string; params: unknown }> = [];

  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    remoteCalls.length = 0;
    setExecuteToolFn(async (toolId, params) => {
      remoteCalls.push({ toolId, params });
      if (toolId === 'project_structured_read') {
        const p = (params ?? {}) as { section?: string; episodeId?: string; relationType?: string };
        if (p.section === 'relationship_graph') {
          return {
            title: 'project_structured_read(relationship_graph)',
            output: '## 人物关系图谱（共 1 条关系边）\n- char-a -> char-b [alliance]「调查搭档」',
            metadata: { ok: true, section: 'relationship_graph' },
          };
        }
        if (p.section === 'overview') {
          return {
            title: 'project_structured_read(overview)',
            output:
              '## 项目总览\n- 书名：霜铁王座\n- 题材标签：西幻\n- 世界宪法：绝不出现无代价复活',
            metadata: { ok: true, section: 'overview' },
          };
        }
        if (p.section === 'episodes') {
          return {
            title: 'project_structured_read(episodes)',
            output:
              p.episodeId === 'ep-1'
                ? '## 集大纲清单（共 1 集）\n### #1 ep-1 霜夜来客'
                : '## 集大纲清单（共 2 集）\n### #1 ep-1 霜夜来客\n### #2 ep-2 密室证词',
            metadata: { ok: true, section: 'episodes' },
          };
        }
        if (p.section === 'decisions') {
          return {
            title: 'project_structured_read(decisions)',
            output:
              '## 创作决策记录（共 1 条）\n### dec-01 [decided]\n- 摘要：凯恩隐藏王室血脉直至第二卷',
            metadata: { ok: true, section: 'decisions' },
          };
        }
        if (p.section === 'writing_rules') {
          return {
            title: 'project_structured_read(writing_rules)',
            output:
              '## 写作规则\n{"pov":"third_limited"}\n## 文风\n冷硬短句风格\n## 世界宪法\n绝不出现无代价复活',
            metadata: { ok: true, section: 'writing_rules' },
          };
        }
      }
      if (toolId === 'craft_catalog_read') {
        return {
          title: 'craft_catalog_read',
          output: '## 手艺指南目录\n- doc-1 (pacing-basics) 节奏基础 [zh-CN]',
          metadata: { ok: true, count: 1 },
        };
      }
      if (toolId === 'craft_doc_read') {
        return {
          title: 'craft_doc_read',
          output: '# 节奏基础\n正文内容\n\n<!-- ADULT_ONLY -->\n成人隐藏段\n<!-- /ADULT_ONLY -->',
          metadata: { ok: true, found: true, slug: (params as { slug?: string })?.slug },
        };
      }
      if (toolId === 'project_meta') {
        return { title: 'project_meta', output: SAMPLE_PROJECT_YAML, metadata: { ok: true } };
      }
      if (toolId === 'catalog_entries') {
        return {
          title: 'catalog_entries (2)',
          output: '## 实体目录\n- char-a · 艾琳（character）\n- char-b · 凯恩（character）',
          metadata: {
            ok: true,
            total: 2,
            rows: [
              { entryId: 'char-a', name: '艾琳', entryType: 'character' },
              { entryId: 'char-b', name: '凯恩', entryType: 'character' },
            ],
          },
        };
      }
      if (toolId === 'get_entry') {
        const id = (params as { entry_id?: string })?.entry_id ?? '';
        return {
          title: `get_entry: ${id}`,
          output: `## 角色 ${id}\n完整设定正文\n\ndistribution_mode: internal_unlocked\n成人隐藏段`,
          metadata: { ok: true },
        };
      }
      if (toolId === 'list_files') {
        const dir = (params as { dirPath?: string })?.dirPath ?? '';
        return {
          title: 'list_files',
          output: dir === 'research' ? 'research/history.md' : '',
          metadata: { ok: true },
        };
      }
      if (toolId === 'read_file') {
        const fp = (params as { filePath?: string })?.filePath ?? '';
        if (fp === 'settings/writing-rules.json') {
          return { title: 'read_file', output: '{"pov":"third_limited"}', metadata: { ok: true } };
        }
        if (fp === 'settings/style.md') {
          return { title: 'read_file', output: '冷硬短句风格', metadata: { ok: true } };
        }
        return { title: 'read_file', output: `FILE:${fp}`, metadata: { ok: true } };
      }
      if (toolId === 'material_library_read') {
        const action = (params as { action?: string })?.action;
        const mp = (params as { materialPath?: string })?.materialPath ?? '';
        if (action === 'read') {
          if (mp === '../project.yaml') {
            return {
              title: 'material_library_read',
              output: '路径非法',
              metadata: { ok: false, reason: 'invalid-material-path' },
            };
          }
          return { title: 'material_library_read', output: `FILE:${mp}`, metadata: { ok: true } };
        }
        return {
          title: 'material_library_read',
          output:
            '## 材料与考据目录\n- [项目材料] `research/history.md`\n- [考据缓存池 · 可调 promote_research_cache 转正] `wiki:test`',
          metadata: { ok: true, count: 2 },
        };
      }
      if (toolId === 'chapter_archive_read') {
        return {
          title: 'chapter_archive_read',
          output: '{"episodeId":"ep-1","brief":"archive"}',
          metadata: { ok: true },
        };
      }
      if (toolId === 'world_sim_read') {
        return {
          title: 'world_sim_read',
          output: '{"storyTimeDays":12,"undercurrents":[]}',
          metadata: { ok: true },
        };
      }
      if (toolId === 'scene_graph_read') {
        return {
          title: 'scene_graph_read',
          output: JSON.stringify(params),
          metadata: { ok: true },
        };
      }
      if (toolId === 'query_story') {
        return {
          title: 'query_story',
          output: '本次阅读范围尚未确定或依据已变化。',
          metadata: {
            ok: false,
            reason: 'read-context-unavailable:source-changed',
            readContextStatus: 'unavailable',
          },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
  });

  it('has zero ghost tools in M2_CORE_READONLY_TOOL_IDS and moves adjudicator to strict oneshot', () => {
    for (const ghost of ['overview_read', 'character_graph_read', 'story_decisions_read']) {
      expect(M2_CORE_READONLY_TOOL_IDS).not.toContain(ghost);
    }
    for (const id of M2_CORE_READONLY_TOOL_IDS) {
      expect(
        registry.get(id),
        `M2_CORE_READONLY_TOOL_IDS "${id}" must be registered`,
      ).toBeDefined();
    }
    expect(M2_SPECIALIST_LOOP_ROLES).not.toContain('adjudicator-agent');
    expect(M2_SPECIALIST_LOOP_ROLES).not.toContain('adjudicator');
    expect(M2_STRICT_ONESHOT_ROLES).toContain('adjudicator-agent');
    expect(M2_STRICT_ONESHOT_ROLES).toContain('adjudicator');
    expect(classifyM2RoleAccess('adjudicator-agent')).toBe('strict-oneshot');
    expect(classifyM2RoleAccess('adjudicator')).toBe('strict-oneshot');

    // Internal shell handlers must NOT be registered as top-level LLM tools
    expect(registry.get('chapter_archive_read')).toBeUndefined();
    expect(registry.get('world_sim_read')).toBeUndefined();
    expect(registry.get('project_structured_read')).toBeUndefined();
    expect(registry.get('craft_catalog_read')).toBeUndefined();
    expect(registry.get('craft_doc_read')).toBeUndefined();
  });

  it('implements all new recall_story modes with batch entry reads, Fail-Closed adult stripping, materials, relationship_graph & chapter_archive', async () => {
    const recall = registry.get('recall_story')!;
    const authorReadCtx = {
      pov: { kind: 'author' as const },
      h: { kind: 'whole-book-author-plan' as const },
      t: { kind: 'unknown' as const, reason: 'none' },
    } as unknown as ToolContext['readContext'];

    // entries batch via catalog_entries + get_entry with Fail-Closed adult stripping
    const entriesRes = await recall.execute(
      { mode: 'entries', entryType: 'character', limit: 5 },
      makeCtx({ readContext: authorReadCtx }),
    );
    expect(entriesRes.metadata?.ok).toBe(true);
    expect(entriesRes.output).toContain('char-a');
    expect(entriesRes.output).toContain('char-b');
    expect(entriesRes.output).not.toContain('成人隐藏段');

    // relationship_graph
    const graphRes = await recall.execute(
      { mode: 'relationship_graph', relationType: 'alliance' },
      makeCtx({ readContext: authorReadCtx }),
    );
    expect(graphRes.metadata?.ok).toBe(true);
    expect(graphRes.output).toContain('char-a -> char-b [alliance]');
    expect(graphRes.output).toContain('调查搭档');

    // materials list + read + traversal rejection
    const matList = await recall.execute(
      { mode: 'materials' },
      makeCtx({ readContext: authorReadCtx }),
    );
    expect(matList.metadata?.ok).toBe(true);
    expect(matList.output).toContain('research/history.md');

    const matRead = await recall.execute(
      { mode: 'materials', materialPath: 'research/history.md' },
      makeCtx({ readContext: authorReadCtx }),
    );
    expect(matRead.metadata?.ok).toBe(true);
    expect(matRead.output).toContain('FILE:research/history.md');

    const matBad = await recall.execute(
      { mode: 'materials', materialPath: '../project.yaml' },
      makeCtx({ readContext: authorReadCtx }),
    );
    expect(matBad.metadata?.ok).toBe(false);
    expect(matBad.metadata?.reason).toBe('invalid-material-path');

    // chapter_archive internal shell delegation
    const archiveRes = await recall.execute(
      { mode: 'chapter_archive', episodeId: 'ep-1' },
      makeCtx({ readContext: authorReadCtx }),
    );
    expect(archiveRes.metadata?.ok).toBe(true);
    expect(JSON.parse(archiveRes.output)).toMatchObject({ episodeId: 'ep-1', brief: 'archive' });

    // Non-author POV refused on author-only structured modes
    const charReadCtx = {
      pov: { kind: 'character' as const, characterSubjectId: 'char-a' },
      h: { kind: 'chapter-bounded' as const, targetOrdinal: 0, includeTargetPreEdit: false },
      t: { kind: 'unknown' as const, reason: 'none' },
    } as unknown as ToolContext['readContext'];
    const deniedGraph = await recall.execute(
      { mode: 'relationship_graph' },
      makeCtx({ readContext: charReadCtx }),
    );
    expect(deniedGraph.metadata?.ok).toBe(false);
    expect(deniedGraph.metadata?.reason).toBe('read-context-pov-restricted');
  });

  it('implements new inspect_plot & inspect_world modes and fixes whole-book scene_graph clipping', async () => {
    const plot = registry.get('inspect_plot')!;
    const world = registry.get('inspect_world')!;
    const wholeBookCtx = makeCtx({
      readContext: {
        pov: { kind: 'author' as const },
        h: { kind: 'whole-book-author-plan' as const },
        t: { kind: 'unknown' as const, reason: 'none' },
      } as unknown as ToolContext['readContext'],
    });

    const ov = await plot.execute({ mode: 'overview' }, wholeBookCtx);
    expect(ov.metadata?.ok).toBe(true);
    expect(ov.output).toContain('霜铁王座');
    expect(ov.output).toContain('西幻');
    expect(ov.output).toContain('绝不出现无代价复活');

    const eps = await plot.execute({ mode: 'episodes' }, wholeBookCtx);
    expect(eps.metadata?.ok).toBe(true);
    expect(eps.output).toContain('霜夜来客');
    expect(eps.output).toContain('密室证词');
    expect(remoteCalls.some((c) => c.toolId === 'project_structured_read')).toBe(true);
    expect(remoteCalls.some((c) => c.toolId === 'project_meta')).toBe(false);

    // Bounded author scope passes episodeId / delegates to Shell project_structured_read
    const boundedCtx = makeCtx({
      readContext: {
        pov: { kind: 'author' as const },
        h: { kind: 'chapter-bounded' as const, targetOrdinal: 0, includeTargetPreEdit: true },
        t: { kind: 'unknown' as const, reason: 'none' },
        presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2'] },
      } as unknown as ToolContext['readContext'],
    });
    const boundedEps = await plot.execute({ mode: 'episodes', episodeId: 'ep-1' }, boundedCtx);
    expect(boundedEps.output).toContain('霜夜来客');
    expect(boundedEps.output).not.toContain('密室证词');

    const decs = await plot.execute({ mode: 'decisions' }, wholeBookCtx);
    expect(decs.metadata?.ok).toBe(true);
    expect(decs.output).toContain('dec-01');
    expect(decs.output).toContain('凯恩隐藏王室血脉直至第二卷');

    // Whole-book author & ordinary Leader dialogue (readContext undefined) scene_graph do NOT force chapterTimeHorizon: true
    const wholeGraph = await plot.execute({ mode: 'scene_graph' }, wholeBookCtx);
    expect(JSON.parse(wholeGraph.output)).not.toHaveProperty('chapterTimeHorizon', true);
    const ordinaryDialogueGraph = await plot.execute({ mode: 'scene_graph' }, makeCtx());
    expect(JSON.parse(ordinaryDialogueGraph.output)).not.toHaveProperty('chapterTimeHorizon', true);
    // Bounded scope keeps chapterTimeHorizon: true by default
    const boundedGraph = await plot.execute({ mode: 'scene_graph' }, boundedCtx);
    expect(JSON.parse(boundedGraph.output)).toMatchObject({ chapterTimeHorizon: true });

    // inspect_world writing_rules & world_sim
    const wr = await world.execute({ mode: 'writing_rules' }, wholeBookCtx);
    expect(wr.metadata?.ok).toBe(true);
    expect(wr.output).toContain('third_limited');
    expect(wr.output).toContain('冷硬短句风格');
    expect(wr.output).toContain('绝不出现无代价复活');

    const ws = await world.execute({ mode: 'world_sim', episodeId: 'ep-1' }, wholeBookCtx);
    expect(ws.metadata?.ok).toBe(true);
    expect(JSON.parse(ws.output)).toMatchObject({ storyTimeDays: 12, undercurrents: [] });
  });

  it('transparently passes through read-context-unavailable:source-changed with ask_author guidance', async () => {
    const recall = registry.get('recall_story')!;
    const res = await recall.execute({ mode: 'search', query: '艾琳' }, makeCtx());
    expect(res.metadata?.ok).toBe(false);
    expect(res.metadata?.reason).toBe('read-context-unavailable:source-changed');
    expect(res.metadata?.sourceChanged).toBe(true);
    expect(res.metadata?.actionRequired).toBe('ask_author_read_context');
    expect(res.output).toContain('read-context-unavailable:source-changed');
    expect(res.output).toContain('ask_author');
    expect(res.output).toContain('readContextChoices');
  });

  it('updates builtin tool descriptions and DEFAULT_CLOSURE_PROMPT to align with 6 facades and sync_chapter_state', () => {
    const readFileDesc = registry.get('read_file')!.description;
    const listFilesDesc = registry.get('list_files')!.description;
    const searchDesc = registry.get('search')!.description;
    expect(readFileDesc).not.toContain('托管设定文档（settings/*.md）可直接读取');
    expect(listFilesDesc).not.toContain('静默阅读视野过滤');
    expect(searchDesc).not.toContain('会静默排除');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('entries');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('relationship_graph');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('materials');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('writing_rules');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('sync_chapter_state');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('read-context-unavailable:source-changed');
  });

  it('sets council/chain-researcher default maxRounds to 60 and enforces gentle N-1 wrap-up + final-round tool block + fallback', async () => {
    expect(DEFAULT_CHAIN_CONSULTATION_LIMITS.maxRounds).toBe(60);
    expect(DEFAULT_COUNCIL_MAX_ROUNDS).toBe(60);
    expect(DEFAULT_READONLY_SUBAGENT_MAX_ROUNDS).toBe(60);

    const mockTool: ToolDefinition = {
      id: 'recall_story',
      description: 'mock',
      parameters: z.object({}),
      execute: vi.fn(async () => ({
        title: 'recall_story',
        output: '真实查证线索：守门人撒谎了',
        metadata: { ok: true },
      })),
    };

    const guard = createReadonlyConvergenceGuard({
      role: 'chain-researcher',
      maxRounds: 4,
      tools: [mockTool],
    });
    const wrapped = guard.wrappedTools[0]!;

    // Round 1 & Round 2 (N-2 = 2): clean without premature scolding (Wave 6B)
    const r1 = await wrapped.execute({}, makeCtx());
    expect(r1.output).toBe('真实查证线索：守门人撒谎了');
    const r2 = await wrapped.execute({}, makeCtx());
    expect(r2.output).toBe('真实查证线索：守门人撒谎了');
    // Round 3 (N-1 = 3): gentle wrap-up reminder injected
    const r3 = await wrapped.execute({}, makeCtx());
    expect(r3.output).toContain('[温和收尾提醒');
    // Round 4 (N = 4): tool execution blocked to force pure synthesis
    const r4 = await wrapped.execute({}, makeCtx());
    expect(r4.output).toContain('[最终轮次已禁工具');
    expect(r4.metadata?.reason).toBe('readonly-final-round-tools-disabled');
    expect(mockTool.execute).toHaveBeenCalledTimes(3);

    const fallback = buildReadonlyEvidenceFallback('chain-researcher', guard.getEvidence(), 4);
    expect(fallback).toContain('真实查证线索：守门人撒谎了');
    expect(fallback).toContain('只读子代理实证汇总兜底');
  });

  it('forces adjudicator-agent to 0 tools and maxRounds=1 and synthesizes empirical fallback when readonly child hits round limit', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-ws1-conv-'));
    try {
      const seenChildInputs: Array<{
        role: string;
        tools: string[];
        maxRounds?: number;
        operationRole?: string;
      }> = [];
      const generate = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));
      const ports = scriptedNativePorts(generate);
      const origRunChild = ports.runNativeChild;
      ports.runNativeChild = vi.fn(async (input) => {
        seenChildInputs.push({
          role: input.role,
          tools: input.tools.map((t) => t.id),
          maxRounds: input.maxRounds,
          operationRole: input.operation?.role,
        });
        if (input.role === 'researcher-agent') {
          // Simulate collecting real tool evidence then hitting native round limit
          (await input.tools[0]) && ports.runNativeChild;
          return origRunChild(input);
        }
        return origRunChild(input);
      });

      const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
      const parent = runtime.createSession({ agentName: 'leader', projectPath });

      // 1. adjudicator-agent forced to 0 tools and maxRounds = 1
      await runtime.runAgentWithExplicitSystem(
        parent.id,
        'adjudicator-agent',
        {},
        {
          allowedTools: ['recall_story', 'inspect_plot'],
          maxRounds: 15,
        },
      );
      expect(seenChildInputs[0]).toMatchObject({
        role: 'adjudicator-agent',
        tools: [],
        maxRounds: 1,
      });

      // 2. readonly child hitting cli-native-visible-round-limit-exceeded after real tool call gets grounded fallback
      let callCount = 0;
      const loopGen = vi.fn<GenerateFn>(async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            content: '',
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc-1',
                name: 'recall_story',
                arguments: JSON.stringify({ mode: 'relationship_graph' }),
              },
            ],
          };
        }
        throw new Error('cli-native-visible-round-limit-exceeded: maxRounds=4');
      });
      const loopPorts = scriptedNativePorts(loopGen);
      const loopRuntime = createWorkflowRuntime({ generate: loopGen, nativeDialogue: loopPorts });
      const loopParent = loopRuntime.createSession({ agentName: 'leader', projectPath });
      const res = await loopRuntime.runAgentWithExplicitSystem(
        loopParent.id,
        'researcher-agent',
        { brief: '核查关系' },
        {
          allowedTools: ['recall_story'],
          maxRounds: 4,
        },
      );
      expect(res.content).toContain('只读子代理实证汇总兜底');
      expect(res.content).toContain('char-a -> char-b');
      expect(res.terminal?.status).toBe('completed');
    } finally {
      closeDb(projectPath);
      rmBestEffort(projectPath);
    }
  });

  it('inspect_world(mode="impacts") 在普通对话回合缺预置 readContext 时通过 resolveNativeReadContext 实时解析，不可用时保持 fail-closed', async () => {
    let observedReadContext: ToolContext['readContext'];
    registry.register({
      id: 'diagnose_impacts',
      description: 'spy diagnose_impacts',
      parameters: z.object({}).passthrough(),
      execute: async (_params, ctx) => {
        observedReadContext = ctx.readContext;
        return {
          title: 'diagnose_impacts',
          output: ctx.readContext ? 'qualified-ok' : 'missing-scope',
          metadata: { ok: Boolean(ctx.readContext) },
        };
      },
    });
    const inspectWorld = registry.get('inspect_world');
    expect(inspectWorld).toBeDefined();

    const built = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
      projectPath: 'C:/fake-project',
      sessionId: 'sess-ws1',
      workId: 'work-ws1',
      originalRequestId: 'req-ws1',
      targetEpisodeId: 'ep-1',
      episodeOutlines: [{ id: 'ep-1', index: 0 }],
      novelChapters: [],
      characterCardIds: [],
      storyTimeEndByEpisode: [],
      provenance: { source: 'native-question', questionEntryId: 'q-1', answerEntryId: 'a-1' },
      hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    });
    if (!built.ok) throw new Error(built.reason);

    const baseTurnRef = { sessionId: 'sess-ws1', originalRequestId: 'req-ws1' };
    const resolveQualified = vi.fn(async () => ({
      status: 'qualified' as const,
      context: built.context,
    }));
    const qualifiedRes = await inspectWorld!.execute(
      { mode: 'impacts' },
      makeCtx({
        nativeTurnReference: baseTurnRef,
        skillExecutor: {
          executeSkillByName: async () => {
            throw new Error('unexpected');
          },
          runSubagent: async () => {
            throw new Error('unexpected');
          },
          runAgentWithExplicitSystem: async () => {
            throw new Error('unexpected');
          },
          runChapterChain: async () => {
            throw new Error('unexpected');
          },
          resolveNativeReadContext: resolveQualified,
        },
      }),
    );
    expect(resolveQualified).toHaveBeenCalledWith('sess-ws1', baseTurnRef, undefined);
    expect(observedReadContext).toBe(built.context);
    expect(qualifiedRes.metadata?.ok).toBe(true);

    observedReadContext = undefined;
    const resolveUnavailable = vi.fn(async () => ({
      status: 'unavailable' as const,
      reason: 'question-required' as const,
    }));
    const unavailableRes = await inspectWorld!.execute(
      { mode: 'impacts' },
      makeCtx({
        nativeTurnReference: baseTurnRef,
        skillExecutor: {
          executeSkillByName: async () => {
            throw new Error('unexpected');
          },
          runSubagent: async () => {
            throw new Error('unexpected');
          },
          runAgentWithExplicitSystem: async () => {
            throw new Error('unexpected');
          },
          runChapterChain: async () => {
            throw new Error('unexpected');
          },
          resolveNativeReadContext: resolveUnavailable,
        },
      }),
    );
    expect(resolveUnavailable).toHaveBeenCalledWith('sess-ws1', baseTurnRef, undefined);
    expect(observedReadContext).toBeUndefined();
    expect(unavailableRes.metadata?.ok).toBe(false);
  });
});
