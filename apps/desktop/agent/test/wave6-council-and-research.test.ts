import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'yaml';
import { z } from 'zod';
import {
  ALL_CORE_READONLY_TOOL_IDS,
  DEEP_INQUIRY_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  assembleChapterChainArtifacts,
  buildNativeReadContext,
  type ChapterChainProjectInput,
  type NativeReadContext,
  type SceneGraph,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import type { RunSnapshot } from '../src/contracts/run';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import {
  CHAIN_CONSULTATION_TOOL_IDS,
  assertToolAllowed,
  classifyTool,
  filterToolsForPolicy,
} from '../src/runtime/toolPolicy';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS,
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ALLOWED_TOOLS,
  CHAIN_RESEARCHER_ROLE,
  DEFAULT_CHAIN_CONSULTATION_LIMITS,
  consultPlotCouncilTool,
  createChainConsultationBudget,
  currentChainConsultationContext,
  executeChainDeepResearch,
  executeChainPlotCouncil,
  readChapterConsultationMode,
  requestDeepResearchTool,
  withChainConsultationContext,
  type ChainConsultationContext,
} from '../src/tool/chain-consultation-tools';
import { assessChapterImportance } from '../src/tool/batch-signals';
import { executeChapterWorkflow } from '../src/tool/write-chapter';
import {
  WRITER_READONLY_TOOL_IDS,
  phase2Prompt,
  verifyRequiredToolReceipts,
  type WriterVerifyInput,
} from '../src/nodes/writer-node';
import { createWriterNode } from './nativeWriterFixture';
import {
  buildDraftWriterVars,
  createReaderAuditNode,
  type AuditRerankIdentity,
} from '../src/nodes/chapter-nodes';
import { createNativeChapterOperation } from '../src/nodes/native-chapter-operation';
import { createWorkflowRuntime, DEFAULT_CLOSURE_PROMPT } from '../src/runtime/workflow';
import { setExecuteToolFn } from '../src/tool/remote';
import {
  setModelPoolCatalogResolver,
  setModelPoolResolver,
  setTaskSlotResolver,
} from '../src/runtime/taskModelRouting';
import { closeDb } from '../src/agent/persistence';
import { fetchRealiaRefsForAudit } from '../src/nodes/chapter-nodes';
import { VERIFIER_TOOL_IDS } from '../src/nodes/research-verifier';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { GenerateResult } from '../src/provider/ipc-provider';
import type { SkillExecutorRef, ToolContext, ToolDefinition } from '../src/types';
import { createFiniteChapterWorkflowFixture } from './finiteChapterWorkflowFixture';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wave6-council-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeTool(id: string): ToolDefinition {
  return {
    id,
    description: `fake ${id}`,
    parameters: z.object({}).passthrough(),
    execute: async () => ({
      title: id,
      output: JSON.stringify({ ok: true, tool: id }),
      metadata: {
        ok: true,
        researchArchiveRead: {
          toolId: id,
          recipe: 'test-receipt:v1',
          basisSha256: 'a'.repeat(64),
          paramsSha256: 'b'.repeat(64),
        },
      },
    }),
  };
}

function makeMinimalRun(
  overrides: Partial<RunSnapshot> = {},
  artifacts: Record<string, unknown> = {},
): RunSnapshot {
  return {
    runId: 'run-wave6-test',
    projectPath: makeTempProject(),
    status: 'running',
    currentNodeId: null,
    completedNodes: [],
    pendingNodes: [],
    artifacts: {
      'draft.initial': {
        title: '第二章 暗巷疑云',
        text: '主角推开雨夜酒馆木门，看到吧台后暗格微露一角，却故意装作毫无察觉。',
        wordCount: 38,
      },
      scene_graph: { nodes: [] },
      chapter_brief: { goal: '推进暗巷接头的心理试探' },
      chapter_brief_input: { episodeId: 'ep-2' },
      settings_context: '设定前缀：冷峻悬疑暗巷接头。',
      ...artifacts,
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    revisionCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeOkJsonResult(payload: unknown): GenerateResult {
  return {
    content: JSON.stringify(payload),
    modelRef: { keyId: 'k-test', modelId: 'm-test' },
  };
}

describe('Wave 6 Macro-Block 6B Part 2 — 方案 C（写前+写后双端触发 + 链内研究/议会会诊 + 6+2 工具面）', () => {
  beforeEach(() => {
    registry.__clearForTest();
  });

  afterEach(() => {
    registry.__clearForTest();
    setTaskSlotResolver(undefined);
    setModelPoolResolver(undefined);
    setModelPoolCatalogResolver(undefined);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      closeDb(dir);
      rmBestEffort(dir);
    }
  });

  it('修复 write-chapter bounded author 设定前缀降级：chapter-bounded + author 传入 author 并剥离未来揭示，reader/character 保持防剧透隔离', async () => {
    const projectDir = makeTempProject();
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-0001.md'),
      '第一章正文：林昭尚未得知真相。',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      [
        'meta:',
        '  name: "Bounded POV Test"',
        '  project_id: "proj-bounded"',
        'creative_brief:',
        '  premise: "全书总设定前提"',
        'asset_cards:',
        '  - id: card-lin',
        '    name: "林昭"',
        '    type: character',
        '    tier: core',
        '    status: active',
        '    summary: "当下基础人设"',
        '    narrative:',
        '      storyFunction: "主角"',
        '    desireAndBottomline:',
        '      coreDesire: "查清真相"',
        '    personality:',
        '      coreTraits: ["警觉"]',
        '    secrets:',
        '      - fact: "第1章作者可见伏笔暗线"',
        '        episodeId: ep-01',
        '      - fact: "第2章才揭晓的未来剧透"',
        '        revealEpisodeId: ep-02',
        '  - id: card-shadow',
        '    name: "暗影幕后人"',
        '    type: character',
        '    tier: core',
        '    status: hidden',
        '    visibility: hidden',
        '    firstAppearance: ep-01',
        '    summary: "作者视角幕后设定摘要"',
        '  - id: card-future',
        '    name: "未来第五章角色"',
        '    type: character',
        '    tier: core',
        '    status: hidden',
        '    visibility: hidden',
        '    firstAppearance: ep-02',
        '    summary: "第二章后才出场，第一章bounded作者也应剥离"',
        'episode_outlines:',
        '  - id: ep-01',
        '    index: 0',
        '    chapterId: ch-0001',
        '    title: "第一章"',
        '    purpose: "开篇"',
        '    core_event: "初入酒馆"',
        '    goal: "写完第一章"',
        '  - id: ep-02',
        '    index: 1',
        '    chapterId: ch-0002',
        '    title: "第二章"',
        '    purpose: "续章"',
        '    core_event: "暗巷接头"',
        '    goal: "写完第二章"',
        'scene_graph:',
        '  nodes:',
        '    - id: sc-01',
        '      title: "场1"',
        '      episodeId: ep-01',
        '      role: core-anchor',
        '      storyTime: 1',
        '      presentationOrder:',
        '        chapter: 1',
        '        pos: 0',
        '      assetRefs: [card-lin]',
        '  edges: []',
        '  lines: [{ id: "main", name: "主线", topology_role: "converging" }]',
        'world_setting:',
        '  premise: "全书总设定前提"',
        'promise_registry:',
        '  version: 0',
        '  promises: []',
        '  beats: []',
        'novel:',
        '  chapters:',
        '    - id: ch-0001',
        '      title: "第一章"',
        '      sort_order: 0',
        '      sections:',
        '        - id: sec-1',
        '          sort_order: 0',
        '          content_file: chapters/ch-0001.md',
        '      wordCount: 20',
        '      status: draft',
      ].join('\n'),
      'utf8',
    );

    const hashFn = (value: unknown) =>
      createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
    const builtAuthor = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
      projectPath: projectDir,
      sessionId: 's-author',
      workId: 'w-test',
      originalRequestId: 'req-author',
      targetEpisodeId: 'ep-01',
      episodeOutlines: [
        { id: 'ep-01', index: 0 },
        { id: 'ep-02', index: 1 },
      ],
      novelChapters: [{ id: 'ch-0001', sort_order: 0 }],
      characterCardIds: ['card-lin'],
      storyTimeEndByEpisode: [],
      provenance: {
        source: 'workbench-answer',
        questionEntryId: '1',
        answerEntryId: '2',
        grantedAtMs: 1,
      },
      hash: hashFn,
    });
    if (!builtAuthor.ok) throw new Error(`builtAuthor failed: ${builtAuthor.reason}`);

    const builtReader = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
      projectPath: projectDir,
      sessionId: 's-author',
      workId: 'w-test',
      originalRequestId: 'req-reader',
      targetEpisodeId: 'ep-01',
      episodeOutlines: [
        { id: 'ep-01', index: 0 },
        { id: 'ep-02', index: 1 },
      ],
      novelChapters: [{ id: 'ch-0001', sort_order: 0 }],
      characterCardIds: ['card-lin'],
      storyTimeEndByEpisode: [],
      provenance: {
        source: 'workbench-answer',
        questionEntryId: '1',
        answerEntryId: '2',
        grantedAtMs: 1,
      },
      hash: hashFn,
    });
    if (!builtReader.ok) throw new Error(`builtReader failed: ${builtReader.reason}`);

    const readContextAuthorBounded: NativeReadContext = builtAuthor.context;
    const readContextReaderBounded: NativeReadContext = builtReader.context;

    let capturedAuthorArtifacts: Record<string, unknown> | undefined;
    let capturedReaderArtifacts: Record<string, unknown> | undefined;

    const makeExecutor = (onCapture: (a: Record<string, unknown>) => void): SkillExecutorRef => ({
      runAgentWithExplicitSystem: vi.fn(async () => ({
        content: '方向：保持节奏\n理由：紧扣设定',
      })),
      loadSkill: async () => undefined,
      runSubagent: async () => ({ content: '' }),
      runChapterChain: vi.fn(async (_sid, initialArtifacts, opts) => {
        await opts?.beforeDagStart?.({ artifacts: initialArtifacts });
        onCapture(initialArtifacts);
        return {
          runId: 'r-test',
          status: 'completed',
          completedNodes: ['draft-writer-agent', 'route-agent'],
          errors: [],
          draftTitle: '第一章',
          wordCount: 100,
          routeDecision: 'accept_as_truth',
        };
      }),
      qualifyChapterLanding: async () => false,
      prepareChapterOperation: async () => undefined,
      resolveNativeReadContext: vi.fn(async (_s, ref) => ({
        status: 'qualified' as const,
        context:
          ref?.originalRequestId === 'req-reader'
            ? readContextReaderBounded
            : readContextAuthorBounded,
      })),
      observeNativeChapterWorldSource: async () =>
        ({ state: 'present', projectId: 'proj-bounded', valueSha256: 'sha-1' }) as never,
    });

    const commonInput = {
      episodeId: 'ep-01',
      chapterBrief: {
        goal: '写好第一章开篇张力',
        tone: '冷峻悬疑',
        doNotWrite: '勿提前剧透第5章秘密',
      },
    };

    const makeCtx = (reqId: string, executor: SkillExecutorRef): ToolContext => ({
      sessionId: 's-author',
      projectPath: projectDir,
      abort: new AbortController().signal,
      skillExecutor: executor,
      nativeTurnReference: {
        sessionId: 's-author',
        originalRequestId: reqId,
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'msg-1',
          callId: `call-${reqId}`,
          callIndex: 0,
          toolName: 'write_chapter',
        },
      },
    });

    const authorExecOut = await executeChapterWorkflow(
      commonInput,
      makeCtx(
        'req-author',
        makeExecutor((a) => {
          capturedAuthorArtifacts = a;
        }),
      ),
    );
    const readerExecOut = await executeChapterWorkflow(
      commonInput,
      makeCtx(
        'req-reader',
        makeExecutor((a) => {
          capturedReaderArtifacts = a;
        }),
      ),
    );

    expect(capturedAuthorArtifacts, authorExecOut.output).toBeDefined();
    expect(capturedReaderArtifacts, readerExecOut.output).toBeDefined();
    const authorSettings = String(capturedAuthorArtifacts!['settings_context'] ?? '');
    const readerSettings = String(capturedReaderArtifacts!['settings_context'] ?? '');

    // Bounded author keeps author-visible hidden card at <= target chapter while still stripping future cards;
    // reader POV strictly omits hidden author-only cards!
    expect(authorSettings).toContain('暗影幕后人');
    expect(authorSettings).not.toContain('未来第五章角色');
    expect(readerSettings).not.toContain('暗影幕后人');
    expect(readerSettings).not.toContain('未来第五章角色');
    expect(capturedAuthorArtifacts!['chapter_importance']).toBeDefined();
    expect(capturedAuthorArtifacts!['director_prewrite_resolution']).toContain(
      '【高难章战前导演执行决议】',
    );
  });

  it('builtin 注册与 toolPolicy 策略：6+2 门面入表，严格封锁 chain-researcher / chain-council-member 及无关写子链', () => {
    registerBuiltinTools();
    for (const id of [
      ...UNIFIED_RETRIEVAL_TOOL_IDS,
      ...CHAIN_CONSULTATION_TOOL_IDS,
      ...DEEP_INQUIRY_TOOL_IDS,
    ]) {
      expect(registry.get(id)).toBeDefined();
    }
    for (const id of CHAIN_CONSULTATION_TOOL_IDS) {
      expect(classifyTool(id)).toBe('read');
    }

    const consultationDefs = CHAIN_CONSULTATION_TOOL_IDS.map((id) => registry.get(id)!);
    // Primary Leader & chapter-chain writer allow 2 consultation tools
    expect(
      filterToolsForPolicy({
        tools: consultationDefs,
        sessionMode: 'execution',
        sessionRole: 'primary',
      }).map((t) => t.id),
    ).toEqual([...CHAIN_CONSULTATION_TOOL_IDS]);
    expect(
      filterToolsForPolicy({
        tools: consultationDefs,
        sessionMode: 'discussion',
        sessionRole: 'child',
        workflowId: 'chapter-chain-writer',
      }).map((t) => t.id),
    ).toEqual([...CHAIN_CONSULTATION_TOOL_IDS]);

    // Unrelated write subchains & consultation sub-roles MUST NOT expose consultation tools
    for (const forbiddenWf of [
      'chapter-chain',
      'chain-researcher',
      'chain-council-member',
      'atlas-authoring',
      'atlas-design',
      'source-update',
      'skill-instruction',
      'director',
      'review-judge',
    ]) {
      expect(
        filterToolsForPolicy({
          tools: consultationDefs,
          sessionMode: 'execution',
          sessionRole: 'child',
          workflowId: forbiddenWf,
        }),
      ).toEqual([]);
      expect(() =>
        assertToolAllowed({
          toolName: 'request_deep_research',
          sessionMode: 'execution',
          sessionRole: 'child',
          workflowId: forbiddenWf,
        }),
      ).toThrow();
    }

    // Physical strip check on chain-researcher & chain-council-member allowlists
    for (const toolId of CHAIN_RESEARCHER_ALLOWED_TOOLS) {
      expect(CHAIN_CONSULTATION_TOOL_IDS as readonly string[]).not.toContain(toolId);
      expect(DEEP_INQUIRY_TOOL_IDS as readonly string[]).not.toContain(toolId);
      expect(toolId.startsWith('dispatch_')).toBe(false);
      expect(classifyTool(toolId)).toBe('read');
    }
    for (const toolId of CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS) {
      expect(CHAIN_CONSULTATION_TOOL_IDS as readonly string[]).not.toContain(toolId);
      expect(DEEP_INQUIRY_TOOL_IDS as readonly string[]).not.toContain(toolId);
      expect(toolId.startsWith('dispatch_')).toBe(false);
      expect(classifyTool(toolId)).toBe('read');
    }
    expect([...CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS]).toEqual([...ALL_CORE_READONLY_TOOL_IDS]);

    // DEEP_INQUIRY_TOOL_IDS remain strictly blocked inside chapter-chain & writer child workflows
    const diDefs = DEEP_INQUIRY_TOOL_IDS.map((id) => registry.get(id)!);
    expect(
      filterToolsForPolicy({
        tools: diDefs,
        sessionMode: 'execution',
        sessionRole: 'child',
        workflowId: 'chapter-chain-writer',
      }),
    ).toEqual([]);
  });

  it('链内零套娃拦截 + 统一预算硬闸（research=3 / council=2 / members=3 / maxRounds=8）+ 耗尽结构化降级 + AbortSignal 级联', async () => {
    const runChildAgent = vi.fn(async (args) => {
      expect(args.maxRounds).toBe(DEFAULT_CHAIN_CONSULTATION_LIMITS.maxRounds);
      if (args.operationRole === CHAIN_RESEARCHER_ROLE) {
        // Attempt nested consultation inside chain-researcher -> MUST hard reject!
        const nestedRes = await executeChainDeepResearch({ question: '企图套娃再研究' });
        const nestedCouncil = await executeChainPlotCouncil({ topic: '企图套娃开议会' });
        expect(nestedRes.ok).toBe(false);
        expect(nestedRes.nestedConsultationRejected).toBe(true);
        expect(nestedRes.code).toBe('nested_consultation_forbidden');
        expect(nestedCouncil.ok).toBe(false);
        expect(nestedCouncil.nestedConsultationRejected).toBe(true);
        return { content: '研究备忘：已完成因果查证' };
      }
      return {
        content: `方向：强化${args.vars.perspective}张力\n理由：有前文事实支撑\n展开：收紧潜台词对白`,
        modelRef: { keyId: 'k-council', modelId: `model-${args.vars.perspective}` },
      };
    });

    const abortController = new AbortController();
    const budget = createChainConsultationBudget();
    const ctx: ChainConsultationContext = {
      projectPath: makeTempProject(),
      leaderSessionId: 'leader-1',
      episodeId: 'ep-3',
      abort: abortController.signal,
      consultDepth: 0,
      budget,
      runChildAgent,
    };

    const ctxTool: ToolContext = {
      sessionId: 'leader-1',
      projectPath: ctx.projectPath,
      abort: abortController.signal,
    };

    await withChainConsultationContext(ctx, async () => {
      // Allowed research calls up to Wave 6B safety valve (DEFAULT_CHAIN_CONSULTATION_LIMITS.maxResearchCalls = 12)
      const maxResearch = DEFAULT_CHAIN_CONSULTATION_LIMITS.maxResearchCalls;
      for (let i = 1; i <= maxResearch; i++) {
        const res = await requestDeepResearchTool.execute({ question: `研究问题 ${i}` }, ctxTool);
        const parsed = JSON.parse(res.output);
        expect(parsed.ok).toBe(true);
        expect(parsed.budgetUsed).toBe(i);
        expect(parsed.budgetLimit).toBe(maxResearch);
      }
      // Next research call -> structured budgetExhausted degradation (no throw!)
      const r4 = await requestDeepResearchTool.execute({ question: '超出安全阀研究' }, ctxTool);
      const p4 = JSON.parse(r4.output);
      expect(p4.ok).toBe(false);
      expect(p4.budgetExhausted).toBe(true);
      expect(r4.metadata?.budgetExhausted).toBe(true);

      // Allowed council calls up to Wave 6B safety valve (DEFAULT_CHAIN_CONSULTATION_LIMITS.maxCouncilCalls = 8)
      const maxCouncil = DEFAULT_CHAIN_CONSULTATION_LIMITS.maxCouncilCalls;
      for (let i = 1; i <= maxCouncil; i++) {
        const res = await consultPlotCouncilTool.execute({ topic: `议会难题 ${i}` }, ctxTool);
        const parsed = JSON.parse(res.output);
        expect(parsed.ok).toBe(true);
        expect(parsed.opinions).toHaveLength(3);
        expect(parsed.resolution).toContain('《议会会诊决议》');
        expect(parsed.budgetUsed).toBe(i);
        expect(parsed.budgetLimit).toBe(maxCouncil);
      }
      // Next council call -> structured budgetExhausted degradation
      const c3 = await consultPlotCouncilTool.execute({ topic: '超出安全阀议会' }, ctxTool);
      const pc3 = JSON.parse(c3.output);
      expect(pc3.ok).toBe(false);
      expect(pc3.budgetExhausted).toBe(true);

      // Direct depth>=1 rejection via tool execution
      await withChainConsultationContext(
        { ...ctx, consultDepth: 1, activeConsultationRole: CHAIN_COUNCIL_MEMBER_ROLE },
        async () => {
          expect(currentChainConsultationContext()?.consultDepth).toBe(1);
          const rejected = await consultPlotCouncilTool.execute({ topic: 'depth1' }, ctxTool);
          const pr = JSON.parse(rejected.output);
          expect(pr.ok).toBe(false);
          expect(pr.nestedConsultationRejected).toBe(true);
        },
      );
    });

    // Cascading AbortSignal must propagate AbortError without swallowing
    const childAbortController = new AbortController();
    const abortedBudget = createChainConsultationBudget();
    const abortCtx: ChainConsultationContext = {
      projectPath: makeTempProject(),
      leaderSessionId: 'leader-abort',
      episodeId: 'ep-4',
      abort: childAbortController.signal,
      consultDepth: 0,
      budget: abortedBudget,
      runChildAgent: async ({ abort }) => {
        expect(abort.aborted).toBe(true);
        throw new DOMException('aborted', 'AbortError');
      },
    };
    childAbortController.abort();
    await expect(executeChainDeepResearch({ question: 'abort test' }, abortCtx)).rejects.toThrow();
  });

  it('0 成本章节重要性评分：覆盖黄金前三章 / 卷首高潮 / core-anchor & fork-point / 主线 payoff / 4+ 人修罗场与 UI 开关', async () => {
    const emptyGraph: SceneGraph = {
      nodes: [],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'author',
    };

    // Normal chapter (index 4, plain scene, no payoff)
    const normal = assessChapterImportance({
      episodeId: 'ep-5',
      episodeOutlines: [
        { id: 'ep-1', index: 0, phase_ref: 'vol-1' },
        { id: 'ep-5', index: 4, phase_ref: 'vol-1' },
        { id: 'ep-6', index: 5, phase_ref: 'vol-1' },
      ],
      sceneGraph: emptyGraph,
    });
    expect(normal.level).toBe('normal');
    expect(normal.autoTriggered).toBe(false);

    // UI force_on overrides normal -> high & autoTriggered
    const forced = assessChapterImportance({
      episodeId: 'ep-5',
      episodeOutlines: [{ id: 'ep-5', index: 4 }],
      sceneGraph: emptyGraph,
      consultationMode: 'force_on',
    });
    expect(forced.level).toBe('high');
    expect(forced.autoTriggered).toBe(true);

    // Core anchor + golden opening -> critical, UI 'off' suppresses auto trigger
    const criticalSceneGraph: SceneGraph = {
      ...emptyGraph,
      nodes: [
        {
          id: 'sc-anchor',
          title: '决裂点',
          episodeId: 'ep-1',
          role: 'fork-point',
          storyTime: 1,
          assetRefs: ['c1', 'c2', 'c3', 'c4'],
          lineTags: [],
          presentationSpans: [],
        },
      ],
    };
    const criticalInfoRelease = {
      version: 1,
      updatedBy: 'author' as const,
      entries: [{ id: 'e1', sceneRef: 'sc-anchor', withhold: ['秘密'], reveal: [] }],
    };

    const critical = assessChapterImportance({
      episodeId: 'ep-1',
      episodeOutlines: [
        { id: 'ep-1', index: 0, phase_ref: 'vol-1' },
        { id: 'ep-2', index: 1, phase_ref: 'vol-1' },
      ],
      sceneGraph: criticalSceneGraph,
      infoReleaseMap: criticalInfoRelease,
    });
    expect(critical.level).toBe('critical');
    expect(critical.autoTriggered).toBe(true);
    expect(critical.reasons.some((r) => r.includes('four-plus-character-info-asymmetry'))).toBe(
      true,
    );

    const suppressed = assessChapterImportance({
      episodeId: 'ep-1',
      episodeOutlines: [
        { id: 'ep-1', index: 0, phase_ref: 'vol-1' },
        { id: 'ep-2', index: 1, phase_ref: 'vol-1' },
      ],
      sceneGraph: criticalSceneGraph,
      infoReleaseMap: criticalInfoRelease,
      consultationMode: 'off',
    });
    expect(suppressed.level).toBe('normal');
    expect(suppressed.autoTriggered).toBe(false);

    // Disk persistence readChapterConsultationMode
    const proj = makeTempProject();
    mkdirSync(path.join(proj, 'settings'), { recursive: true });
    writeFileSync(
      path.join(proj, 'settings', 'chapter-consultation-modes.json'),
      JSON.stringify({ 'ch-9': 'force_on', 'ep-10': 'off' }),
      'utf8',
    );
    expect(await readChapterConsultationMode(proj, 'ch-9', 'ep-9')).toBe('force_on');
    expect(await readChapterConsultationMode(proj, 'ch-unknown', 'ep-10')).toBe('off');
    expect(await readChapterConsultationMode(proj, 'ch-missing', 'ep-missing')).toBe('auto');
  });

  it('写手全只读+2 工具面 + REQUIRED_SPEC_TOOL_FAMILIES 门面/旧工具双兼容回执校验 + 主动回翻/高难会诊提示词', async () => {
    expect([...WRITER_READONLY_TOOL_IDS]).toEqual([
      ...ALL_CORE_READONLY_TOOL_IDS,
      ...CHAIN_CONSULTATION_TOOL_IDS,
      'skill',
      'skill_resource_list',
      'skill_resource_read',
    ]);

    for (const id of WRITER_READONLY_TOOL_IDS) registry.register(makeFakeTool(id));
    for (const legacyId of [
      'query_world_state',
      'atlas_read',
      'query_cognition_graph',
      'query_promise',
    ]) {
      registry.register(makeFakeTool(legacyId));
    }

    // Check unified facade receipts satisfy ALL 4 required specs ('world', 'atlas', 'cognition', 'promise')
    const briefJson = JSON.stringify({
      plan: '按 6 门面核查完毕',
      entries: [
        { ref: 'card-lin', kind: 'asset', key_facts: [{ fact: '旧伤', source: '人物卡' }] },
      ],
      issues: [],
      execution_plan: [{ scene_ref: 'sc-1', beat_coverage: '接头', notes: '短句' }],
      deviations: [],
    });
    const draftJson = JSON.stringify({
      title: '第二章',
      text: '正文'.repeat(120),
      wordCount: 240,
      chapterId: 'ch-2',
    });
    const castJson = JSON.stringify({
      synopsis: '接头',
      present: [{ name: '林昭' }],
      mentioned: [],
    });

    let round = 0;
    const mountedPhase1ToolIds: string[] = [];
    const generate: GenerateFn = vi.fn(async (messages, _system, tools) => {
      round += 1;
      if (round === 1) {
        mountedPhase1ToolIds.push(...tools.map((t) => t.id));
        // Call unified facades covering all 4 specs
        return {
          content: '',
          toolCalls: [
            {
              id: 'c1',
              name: 'inspect_world',
              arguments: JSON.stringify({ mode: 'bundle', subjectIds: ['hero'] }),
            },
            {
              id: 'c2',
              name: 'inspect_atlas',
              arguments: JSON.stringify({ mode: 'scene_readback' }),
            },
            { id: 'c3', name: 'inspect_plot', arguments: JSON.stringify({ mode: 'promise' }) },
          ],
        };
      }
      if (round === 2) {
        // Verify Phase 1 prompt mentions lookback + expanded high-difficulty consultation guidelines
        const p1User =
          messages.find((m) => m.role === 'user' && m.content.includes('第一步·动笔前自查'))
            ?.content ?? '';
        expect(p1User).toContain('read_chapters');
        expect(p1User).toContain('request_deep_research');
        expect(p1User).toContain('consult_plot_council');
        expect(p1User).toContain('角色性格');
        expect(p1User).toContain('悬疑');
        return { content: `${briefJson}\n<RESEARCH_BRIEF_READY>` };
      }
      if (round === 3) {
        const p2User = messages[messages.length - 1]?.content ?? '';
        expect(p2User).toContain('request_deep_research');
        expect(p2User).toContain('consult_plot_council');
        return { content: `${draftJson}\n<DRAFT_READY>` };
      }
      return { content: `${castJson}\n<CAST_DECLARATION_READY>` };
    });

    const verifierPass = vi.fn(async (_input: WriterVerifyInput) => ({
      status: 'pass' as const,
      degraded: false,
    }));

    const node = createWriterNode({
      generate,
      verifier: verifierPass,
    });
    const run = makeMinimalRun(
      {},
      {
        chapter_brief: {
          goal: '暗巷接头',
          requiredToolCheckSpecs: ['world', 'atlas', 'cognition', 'promise'],
        },
        director_prewrite_resolution: '【高难章战前导演执行决议】\n- 强化暗巷压迫感',
      },
    );
    const vars = buildDraftWriterVars(run);
    expect(vars.chapterTask).toContain('【高难章战前导演执行决议】');

    const res = await node.run({ run, requirement: 'ep-2' });
    expect(res.stateKey, JSON.stringify(res.artifact)).toBe('draft.initial');
    expect((res.artifact as { text: string }).text).toContain('正文');
    expect(generate).toHaveBeenCalledTimes(4);
    expect(mountedPhase1ToolIds).toEqual([
      ...ALL_CORE_READONLY_TOOL_IDS,
      ...CHAIN_CONSULTATION_TOOL_IDS,
      'skill',
      'skill_resource_list',
      'skill_resource_read',
    ]);

    // Partial mismatch test: inspect_world(mode="slice") does NOT falsely satisfy 'cognition' spec
    let mismatchRounds = 0;
    const mismatchGen: GenerateFn = vi.fn(async () => {
      mismatchRounds += 1;
      if (mismatchRounds === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'm1', name: 'inspect_world', arguments: JSON.stringify({ mode: 'slice' }) },
            { id: 'm2', name: 'inspect_plot', arguments: JSON.stringify({ mode: 'outline' }) }, // NOT promise!
          ],
        };
      }
      return { content: `${briefJson}\n<RESEARCH_BRIEF_READY>` };
    });
    const blockedRes = await createWriterNode({
      generate: mismatchGen,
      verifier: verifierPass,
    }).run({
      run: makeMinimalRun(
        {},
        { chapter_brief: { goal: 'g', requiredToolCheckSpecs: ['cognition', 'promise'] } },
      ),
      requirement: 'ep-2',
    });
    expect(blockedRes.stateKey).toBe('draft-writer-agent');
    expect(
      (blockedRes.artifact as { error: boolean; code: string; missingSpecs: string[] }).error,
    ).toBe(true);
    expect((blockedRes.artifact as { missingSpecs: string[] }).missingSpecs).toEqual([
      'cognition',
      'promise',
    ]);

    // Legacy tool IDs remain backward-compatible in verifyRequiredToolReceipts
    const legacyAudit = verifyRequiredToolReceipts(
      ['world', 'atlas', 'cognition', 'promise'],
      [
        {
          id: 'a-legacy',
          role: 'assistant',
          content: '',
          createdAt: 1,
          toolCalls: [
            {
              id: 'l1',
              name: 'query_world_state',
              arguments: JSON.stringify({ subjectId: 'hero' }),
            },
            { id: 'l2', name: 'atlas_read', arguments: JSON.stringify({ collection: 'objects' }) },
            { id: 'l3', name: 'query_cognition_graph', arguments: JSON.stringify({}) },
            { id: 'l4', name: 'query_promise', arguments: JSON.stringify({ episodeId: 'ep-2' }) },
          ],
        },
        {
          id: 't-legacy',
          role: 'tool',
          content: 'ok',
          createdAt: 2,
          toolResults: [
            {
              toolCallId: 'l1',
              toolName: 'query_world_state',
              output: 'ok',
              metadata: { ok: true },
            },
            { toolCallId: 'l2', toolName: 'atlas_read', output: 'ok', metadata: { ok: true } },
            {
              toolCallId: 'l3',
              toolName: 'query_cognition_graph',
              output: 'ok',
              metadata: { ok: true },
            },
            { toolCallId: 'l4', toolName: 'query_promise', output: 'ok', metadata: { ok: true } },
          ],
        },
      ],
    );
    expect(legacyAudit.ok).toBe(true);
    expect(legacyAudit.missingSpecs).toEqual([]);

    // Check YAML prompt and Phase 2 helper wording
    const writerYaml = await loadAgentPrompt('draft-writer-agent');
    expect(writerYaml.system).toContain('recall_story');
    expect(writerYaml.system).toContain('read_chapters');
    expect(writerYaml.system).toContain('request_deep_research');
    expect(writerYaml.system).toContain('consult_plot_council');
    expect(writerYaml.system).toContain('悬疑');
    expect(phase2Prompt(JSON.parse(briefJson))).toContain('consult_plot_council');
  });

  it('外层 createReaderAuditNode：withRetrievalQuerySession + rerankIdentity、保留 oneShot tools=[] 契约、写后高难触发 + consultationRequests 二次仲裁', async () => {
    registry.register(makeFakeTool('query_craft'));
    const observedIdentities: Array<AuditRerankIdentity | undefined> = [];
    const withRetrievalQuerySession = vi.fn(
      async <T>(fn: () => Promise<T>, id?: AuditRerankIdentity) => {
        observedIdentities.push(id);
        return fn();
      },
    );

    const childCalls: string[] = [];
    const budget = createChainConsultationBudget();
    const consultCtx: ChainConsultationContext = {
      projectPath: makeTempProject(),
      leaderSessionId: 'leader-audit',
      episodeId: 'ep-high',
      abort: new AbortController().signal,
      consultDepth: 0,
      budget,
      runChildAgent: async (args) => {
        childCalls.push(`${args.operationRole}:${args.vars.perspective ?? 'researcher'}`);
        if (args.operationRole === CHAIN_RESEARCHER_ROLE) {
          return { content: '核查结论：酒馆暗格在第 1 章已埋伏笔，并非吃书。' };
        }
        return {
          content: `方向：保留暗格伏笔，仅收紧潜台词\n理由：前文第1章已有呼应`,
        };
      },
    };

    const generate: GenerateFn = vi.fn(async (_messages, _system, tools, _abort, opts) => {
      // HARD CONTRACT: inner multi-review-agent oneShot MUST NEVER receive a tool loop!
      expect(tools).toEqual([]);
      expect(opts?.nativeJsonCompletion).toEqual({
        version: 1,
        source: 'reader-audit-json-repair',
      });

      if (generate.mock.calls.length === 1) {
        return makeOkJsonResult({
          verdict: 'revise',
          summary: '初审怀疑暗格突然出现属于穿帮，请求核查。',
          dimensions: [
            {
              name: 'consistency',
              findings: [
                {
                  severity: 'block',
                  quote: '看到吧台后暗格微露一角',
                  location: '句1',
                  explanation: '需确认前文是否埋过暗格',
                },
              ],
            },
          ],
          reasons: ['待核查暗格来源'],
          consultationRequests: [
            {
              kind: 'deep_research',
              question: '第 1 章是否已经埋设酒馆吧台暗格伏笔？',
              focus: 'foreshadowing',
            },
          ],
        });
      }
      // Secondary arbitration output
      return makeOkJsonResult({
        verdict: 'pass',
        summary: '经链内研究与议会终裁：暗格系第 1 章伏笔兑现，撤回误报 block。',
        dimensions: [],
        reasons: ['已通过链内联合仲裁：第 1 章已铺垫暗格伏笔'],
      });
    });

    const node = createReaderAuditNode({
      generate,
      taskType: 'multi-review',
      withRetrievalQuerySession,
    });

    const run = makeMinimalRun(
      {},
      {
        project_meta: { projectId: 'proj-audit-rerank' },
        genreContract: { genre_tags: ['悬疑'] },
        chapter_importance: {
          level: 'high',
          score: 4,
          reasons: ['turning-point(sc-1:core-anchor)'],
          mode: 'auto',
          autoTriggered: true,
        },
      },
    );

    const out = await withChainConsultationContext(consultCtx, () =>
      node.run({ run, requirement: 'ep-high' }),
    );

    expect(withRetrievalQuerySession).toHaveBeenCalledTimes(1);
    expect(observedIdentities[0]).toMatchObject({
      projectId: 'proj-audit-rerank',
      priority: 'background',
    });
    expect(childCalls).toContain(`${CHAIN_RESEARCHER_ROLE}:researcher`);
    expect(childCalls.some((c) => c.startsWith(`${CHAIN_COUNCIL_MEMBER_ROLE}:`))).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(out.stateKey).toBe('review.latest');
    expect((out.artifact as { verdict: string }).verdict).toBe('pass');
    expect(budget.researchCalls).toBe(1);
    expect(budget.councilCalls).toBe(1);

    const multiReviewYaml = await loadAgentPrompt('multi-review-agent');
    expect(multiReviewYaml.userTemplate).toContain('consultationRequests');

    // Disputed revisionCount >= 1 + block on a NORMAL chapter also triggers post-write consultation within remaining budget
    const disputedBudget = createChainConsultationBudget();
    const disputedCtx: ChainConsultationContext = {
      ...consultCtx,
      budget: disputedBudget,
    };
    const disputedGen: GenerateFn = vi.fn(async () => {
      if (disputedGen.mock.calls.length === 1) {
        return makeOkJsonResult({
          verdict: 'revise',
          summary: '修订第2轮仍有block争议',
          dimensions: [
            {
              name: 'consistency',
              findings: [
                { severity: 'block', quote: '吧台暗格', location: '句1', explanation: '争议点' },
              ],
            },
          ],
          reasons: ['争议未消'],
        });
      }
      return makeOkJsonResult({
        verdict: 'pass',
        summary: '争议仲裁通过',
        dimensions: [],
        reasons: ['已仲裁收敛'],
      });
    });
    const disputedOut = await withChainConsultationContext(disputedCtx, () =>
      createReaderAuditNode({ generate: disputedGen, taskType: 'multi-review' }).run({
        run: makeMinimalRun(
          { revisionCount: 1 },
          {
            chapter_importance: {
              level: 'normal',
              score: 0,
              reasons: [],
              mode: 'auto',
              autoTriggered: false,
            },
          },
        ),
        requirement: 'ep-normal',
      }),
    );
    expect(disputedGen).toHaveBeenCalledTimes(2);
    expect((disputedOut.artifact as { verdict: string }).verdict).toBe('pass');
    expect(disputedBudget.researchCalls).toBe(1);
    expect(disputedBudget.councilCalls).toBe(1);
  });

  it('DEFAULT_CLOSURE_PROMPT 更新 + UI writing.yaml 双语 consultationMode 100% 对等 + native-chapter-operation consultation key 绑定', async () => {
    for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(DEFAULT_CLOSURE_PROMPT).toContain(facadeId);
    }
    for (const diId of DEEP_INQUIRY_TOOL_IDS) {
      expect(DEFAULT_CLOSURE_PROMPT).toContain(diId);
    }
    expect(DEFAULT_CLOSURE_PROMPT).toContain('closure-ref://');
    expect(DEFAULT_CLOSURE_PROMPT).not.toContain('three archive file paths');

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
    const zhYaml = yaml.parse(
      readFileSync(
        path.join(repoRoot, 'apps/desktop/client/ui/src/shared/i18n/zh-CN/writing.yaml'),
        'utf8',
      ),
    ) as { writing: { consultationMode?: Record<string, unknown> } };
    const enYaml = yaml.parse(
      readFileSync(
        path.join(repoRoot, 'apps/desktop/client/ui/src/shared/i18n/en-US/writing.yaml'),
        'utf8',
      ),
    ) as { writing: { consultationMode?: Record<string, unknown> } };
    expect(zhYaml.writing.consultationMode).toBeDefined();
    expect(enYaml.writing.consultationMode).toBeDefined();
    expect(Object.keys(zhYaml.writing.consultationMode!).sort()).toEqual(
      Object.keys(enYaml.writing.consultationMode!).sort(),
    );

    const proj = makeTempProject();
    const op = createNativeChapterOperation({
      ports: {
        readNativeOperation: async () => ({
          projectPath: proj,
          sessionId: 's-root',
          originalRequestId: 'req-root',
        }),
        createNativeChapterSourceValidator: async () => ({
          sourceRevisions: {},
          bindOperation: async () => undefined,
          validateSource: async () => undefined,
        }),
      } as never,
      projectPath: proj,
      parentSessionId: 's-root',
      artifacts: {
        chapter_brief_input: { episodeId: 'ep-1' },
      },
      resuming: false,
      control: {
        original: {
          sessionId: 's-root',
          originalRequestId: 'req-root',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-0',
            callId: 'call-0',
            callIndex: 0,
            toolName: 'write_chapter',
          },
        },
        basis: { version: 1, project: {}, style: {}, world: {}, priorChapters: [] } as never,
      },
    });
    const resChild = await op.dispatchedChild('chain-researcher', 'c1');
    const councilChild = await op.dispatchedChild('chain-council-member', 'c2');
    expect(resChild.invocationKey).toBe(
      'chain:chapter:s-root:leaf:msg-0:0:call-0:consultation:chain-researcher:1',
    );
    expect(councilChild.invocationKey).toBe(
      'chain:chapter:s-root:leaf:msg-0:0:call-0:consultation:chain-council-member:2',
    );
    expect(createWorkflowRuntime).toBeTypeOf('function');
  });

  it('CR-wave6-1 回归：直调真 runAgentWithExplicitSystem 放行链内议会并保留 workbench-discussion 守卫、预算回滚、模型兜底与三路径文案', async () => {
    const projectDir = makeTempProject();
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      yaml.stringify({
        novel: { title: '议会回归测试', status: 'writing', current_phase: 1, chapters: [] },
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '第一章', core_event: '暗巷突围', importance: 'critical' },
        ],
      }),
      'utf8',
    );
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '方向：收紧信息差与动机伏笔\n理由：避免主角降智\n展开：让反派先试探',
      finishReason: 'stop',
    }));
    const runtime = createWorkflowRuntime({
      generate,
      nativeDialogue: scriptedNativePorts(generate),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath: projectDir });

    // 1. 原 workbench-discussion-exact-plan-required 守卫绝不放松（无标记或脱离链内会诊上下文伪造标记均拒绝）
    await expect(
      runtime.runAgentWithExplicitSystem(session.id, 'council-member-agent', {
        topic: 't',
        perspective: 'p',
        instruction: 'i',
        round: '1',
        othersOutput: '',
      }),
    ).rejects.toThrow('workbench-discussion-exact-plan-required');

    await expect(
      runtime.runAgentWithExplicitSystem(
        session.id,
        'council-member-agent',
        { topic: 't', perspective: 'p', instruction: 'i', round: '1', othersOutput: '' },
        { chainConsultationMember: true },
      ),
    ).rejects.toThrow('workbench-discussion-exact-plan-required');

    // 2. 经 executeChainPlotCouncil + 真 runtime.runAgentWithExplicitSystem 在有效链内会诊上下文下放行成功
    const budget = createChainConsultationBudget(undefined);
    const syncSpy = vi.fn();
    const realRunner = (
      args: import('../src/tool/chain-consultation-tools').ChainConsultationChildRunArgs,
    ) =>
      runtime.runAgentWithExplicitSystem(session.id, args.role, args.vars, {
        abort: args.abort,
        spawnDepth: 1,
        allowedTools: [...args.allowedTools],
        maxRounds: args.maxRounds,
        ...(args.chainConsultationMember ? { chainConsultationMember: true } : {}),
        ...(args.modelOverride ? { modelOverride: args.modelOverride } : {}),
        ...(args.sceneTag ? { sceneTag: args.sceneTag } : {}),
      });
    const consultCtx: ChainConsultationContext = {
      projectPath: projectDir,
      leaderSessionId: session.id,
      episodeId: 'ep-1',
      abort: new AbortController().signal,
      consultDepth: 0,
      budget,
      syncBudgetArtifact: syncSpy,
      runChildAgent: realRunner,
    };
    const councilRes = await withChainConsultationContext(consultCtx, () =>
      executeChainPlotCouncil(
        { topic: '暗巷突围该如何保持智斗张力？', memberCount: 2 },
        consultCtx,
      ),
    );
    expect(councilRes.ok).toBe(true);
    expect(councilRes.opinions).toHaveLength(2);
    expect(budget.councilCalls).toBe(1);

    // 3. 失败/空意见必须回滚 researchCalls / councilCalls 预算
    const failBudget = createChainConsultationBudget(undefined);
    const failSync = vi.fn();
    const emptyCouncilCtx: ChainConsultationContext = {
      ...consultCtx,
      budget: failBudget,
      syncBudgetArtifact: failSync,
      runChildAgent: async () => ({ content: '   ' }),
    };
    const emptyRes = await withChainConsultationContext(emptyCouncilCtx, () =>
      executeChainPlotCouncil({ topic: '空意见回滚' }, emptyCouncilCtx),
    );
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.code).toBe('council_no_valid_opinions');
    expect(emptyRes.budgetUsed).toBe(0);
    expect(failBudget.councilCalls).toBe(0);

    const errResearchCtx: ChainConsultationContext = {
      ...consultCtx,
      budget: failBudget,
      syncBudgetArtifact: failSync,
      runChildAgent: async () => {
        throw new Error('child-network-error');
      },
    };
    const errResearchRes = await withChainConsultationContext(errResearchCtx, () =>
      executeChainDeepResearch({ question: '子研究报错回滚' }, errResearchCtx),
    );
    expect(errResearchRes.ok).toBe(false);
    expect(errResearchRes.code).toBe('research_execution_failed');
    expect(errResearchRes.budgetUsed).toBe(0);
    expect(failBudget.researchCalls).toBe(0);
    expect(failSync).toHaveBeenCalled();

    // 4. !pools 时仍使用 slotFallback，并过滤非文本模型（embedding/rerank/image）
    const seenOverrides: Array<string | undefined> = [];
    setModelPoolCatalogResolver(() => undefined);
    setTaskSlotResolver(() => ({ keyId: 'k-fb', modelId: 'claude-sonnet-4' }));
    const fbCtx: ChainConsultationContext = {
      ...consultCtx,
      budget: createChainConsultationBudget(undefined),
      runChildAgent: async (a) => {
        seenOverrides.push(a.modelOverride);
        return { content: '方向：保持节奏\n理由：兜底模型有效' };
      },
    };
    await withChainConsultationContext(fbCtx, () =>
      executeChainPlotCouncil({ topic: '无 pool 用 slotFallback', memberCount: 2 }, fbCtx),
    );
    expect(seenOverrides).toEqual(['k-fb::claude-sonnet-4', 'k-fb::claude-sonnet-4']);

    seenOverrides.length = 0;
    setModelPoolCatalogResolver(() => ({
      mixed: [
        { keyId: 'k-emb', modelId: 'BAAI/bge-m3' },
        { keyId: 'k-rerank', modelId: 'Pro/BAAI/bge-reranker-v2-m3' },
        { keyId: 'k-img', modelId: 'black-forest-labs/FLUX.1-dev' },
        { keyId: 'k-txt', modelId: 'deepseek-chat' },
      ],
    }));
    setTaskSlotResolver(() => ({ keyId: 'k-judge', modelId: 'gpt-4o' }));
    await withChainConsultationContext(fbCtx, () =>
      executeChainPlotCouncil({ topic: '过滤非文本模型', memberCount: 3 }, fbCtx),
    );
    expect(seenOverrides).toEqual([
      'k-txt::deepseek-chat',
      'k-judge::gpt-4o',
      'k-txt::deepseek-chat',
    ]);

    // 5. VERIFIER_TOOL_IDS 与 DEFAULT_CLOSURE_PROMPT 校验
    expect([...VERIFIER_TOOL_IDS]).toEqual([...UNIFIED_RETRIEVAL_TOOL_IDS]);
    for (const cId of CHAIN_CONSULTATION_TOOL_IDS) {
      expect(VERIFIER_TOOL_IDS).not.toContain(cId);
    }
    expect(DEFAULT_CLOSURE_PROMPT).not.toContain('.closure/inquiries/');
    expect(DEFAULT_CLOSURE_PROMPT).not.toContain(
      'research/<YYYYMMDD>-<slug>-<shortId>/LANDING_REPORT.md',
    );
    expect(DEFAULT_CLOSURE_PROMPT).toContain('human-readable Chinese titles');
    expect(DEFAULT_CLOSURE_PROMPT).not.toContain('settings/inquiry-reports/');
    expect(DEFAULT_CLOSURE_PROMPT).not.toContain('.closure/history');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('closure-ref://');
  });

  it('CR-wave6-1 回归：runChapterChain beforeDagStart 在链内执行且 resume.fromSnapshot 不重复触发；fetchRealiaRefsForAudit 容忍单窗失败', async () => {
    const projectDir = makeTempProject();
    let briefCalls = 0;
    const generate = vi.fn<GenerateFn>(async () => {
      briefCalls += 1;
      return {
        content: JSON.stringify({ verdict: 'pass', summary: '卡可写', findings: [] }),
        finishReason: 'stop',
      };
    });
    registerBuiltinTools();
    setExecuteToolFn(async (toolId) => ({ title: toolId, output: `(${toolId} finite fixture)` }));
    const fixture = createFiniteChapterWorkflowFixture({ projectPath: projectDir, generate });
    try {
      const runtime = fixture.runtime;
      const session = runtime.createSession({ agentName: 'writer', projectPath: projectDir });

      const beforeSpy = vi.fn(async ({ artifacts }: { artifacts: Record<string, unknown> }) => {
        expect(currentChainConsultationContext()).toBeDefined();
        artifacts['director_prewrite_resolution'] = '【高难章战前导演执行决议】\n- 强化伏笔';
        const briefIn = artifacts['chapter_brief_input'] as Record<string, unknown> | undefined;
        if (briefIn) briefIn.directorPrewriteResolution = artifacts['director_prewrite_resolution'];
      });
      const initialArtifacts: Record<string, unknown> = {
        chapter_brief_input: { episodeId: 'ep-1', brief: { goal: '守住城门' } },
        scene_graph: { nodes: [{ id: 'sc-1', episodeId: 'ep-1' }], edges: [], lines: [] },
        episode_outlines: [{ id: 'ep-1', index: 0, title: '第1章', core_event: '守城' }],
        settings_context: 'PREFIX_SETTINGS_TEXT',
        promise_registry: { promises: [], beats: [], version: 0 },
        asset_cards: [],
      };
      await fixture.admit(session.id, initialArtifacts);
      const paused = await runtime.runChapterChain(session.id, initialArtifacts, {
        requirement: 'ep-1',
        mode: { pauseStages: ['brief'], escalateMode: 'ask' },
        beforeDagStart: beforeSpy,
      });
      expect(paused.status).toBe('paused');
      expect(beforeSpy).toHaveBeenCalledTimes(1);
      expect(briefCalls).toBeGreaterThanOrEqual(1);

      // resume fromSnapshot with director_prewrite_resolution already populated -> beforeDagStart must not re-run!
      const resumeBeforeSpy = vi.fn(async () => undefined);
      const snap = runtime.getChainSnapshot(session.id);
      expect(snap?.artifacts['director_prewrite_resolution']).toContain(
        '【高难章战前导演执行决议】',
      );
      await runtime
        .runChapterChain(
          session.id,
          {},
          {
            requirement: 'ep-1',
            resume: { fromSnapshot: true },
            mode: { pauseStages: ['brief'], escalateMode: 'ask' },
            beforeDagStart: resumeBeforeSpy,
          },
        )
        .catch(() => undefined);
      expect(resumeBeforeSpy).not.toHaveBeenCalled();
    } finally {
      setExecuteToolFn(undefined);
      fixture.dispose();
    }

    // fetchRealiaRefsForAudit Promise.allSettled resilience
    registry.__clearForTest();
    let execIdx = 0;
    registry.register({
      id: 'query_craft',
      description: 'mock craft',
      parameters: z.object({ query: z.string(), k: z.number().optional() }),
      execute: async () => {
        execIdx += 1;
        if (execIdx === 1) throw new Error('window-1-failed');
        return {
          title: 'query_craft',
          output: '## 油灯考据\n【真材实料考据】古式油灯熄灭规律',
          metadata: {
            count: 1,
            hits: [{ id: 'c-ok', title: '油灯考据', score: 0.9, snippet: '油灯熄灭前先爆灯花' }],
          },
        };
      },
    });
    const longDraft = '甲'.repeat(2500);
    const realiaOut = await fetchRealiaRefsForAudit(projectDir, longDraft, 'reader-audit-agent');
    expect(realiaOut).toContain('油灯');
  });
});
