import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LEGACY_SCATTERED_READ_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  applyAssetCardActionsWithGuard,
  buildCascadeCleanupForCard,
  buildCascadeCleanupForEpisode,
  buildCascadeCleanupForScene,
  chapterSchema,
  inspectPlotModeSchema,
  inspectWorldModeSchema,
  recallStoryModeSchema,
  scanDeleteImpactForCard,
  scanDeleteImpactForEpisode,
  scanDeleteImpactForScene,
  searchCraftModeSchema,
  type AssetCard,
  type PromiseRegistry,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { evaluatePreWriteReadinessValve } from '@closure/shared-contracts/agent-tools';
import {
  WRITE_CHAPTER_PREWRITE_REMEDIATION_TOOLS,
  normalizeWorkbenchScopeForRequest,
  workbenchRequestExecutionTool,
} from '../src/tool/workbench';
import {
  dispatchCouncilMemberTool,
  formatDiscussionPlanPrompt,
  resolveCouncilMemberAllowedTools,
} from '../src/tool/dispatch-council';
import {
  M2_CORE_READONLY_TOOL_IDS,
  M2_SPECIALIST_LOOP_ROLES,
  M2_STRICT_ONESHOT_ROLES,
  isStrictOneshotRole,
} from '../src/agent/agentDefinitions';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import {
  boundedAllowedEpisodeIdSet,
  formatEpisodeOutlines,
  sanitizeOutputForNativeReadContext,
} from '../src/tool/unified-retrieval';
import {
  buildProgressiveMcpToolSurface,
  getToolDisclosureThreshold,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
} from '../src/tool/progressiveDisclosure';
import { RETIRED_LEGACY_READ_TOOL_COUNT } from '../src/tool/internalLegacyDelegates';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import {
  assertToolAllowed,
  classifyTool,
  filterToolsForPolicy,
  normalizeWorkbenchWriteParameters,
  stricterMode,
} from '../src/runtime/toolPolicy';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import {
  isAuthorizedDirectWriteMode,
  loadChainProjectInput,
  projectCharacterGraphEdges,
  writeChapterTool,
} from '../src/tool/write-chapter';
import { compilePromiseTasks } from '../src/nodes/brief-compiler-node';
import { extractRelationalGraphActionsFromWrites } from '../src/nodes/world-extractor-node';
import { planBriefStructuralFingerprint, runChain } from '../src/runtime/chainRunner';
import { buildSessionStateSnapshot } from '../src/runtime/workflow/sessionStateNote';
import {
  isBenignBreathContext,
  runAuditRescue,
  scanPlatformAuditRedlines,
} from '../src/writing-rules/auditRescue';
import type { ChainNodeDef } from '../src/contracts/run';

/**
 * 架构护栏单测（docs/architecture/agent/creation-loop-and-tools-contract.md）：
 * 永久钉死 Wave 6 六大只读门面、零幽灵工具、裁决零工具单轮、五态权限对等、
 * WS-2 关系图/伏笔单源合流、1A 缺分场诚实门禁、规划环结构指纹早退、2A 提醒与 auditRescue 清理。
 */
describe('Creation Loop & Tools Architecture Contract Guardrails', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    registerBuiltinTools();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1. M2_CORE_READONLY_TOOL_IDS has zero unregistered ghost tools', () => {
    const unregistered = M2_CORE_READONLY_TOOL_IDS.filter((id) => !registry.get(id));
    expect(unregistered).toEqual([]);
  });

  it('2. UNIFIED_RETRIEVAL_TOOL_IDS has strictly 6 facades, all 9 new modes online, and pure top-level z.object schemas (zero allOf)', () => {
    expect([...UNIFIED_RETRIEVAL_TOOL_IDS]).toEqual([
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
    ]);

    // 全部新增 mode（含 Wave 17 `sessions`）必须在线，且内部委托 `session_history_read` 绝不暴露至顶层公开工具面
    for (const mode of [
      'entries',
      'relationship_graph',
      'materials',
      'chapter_archive',
      'sessions',
    ]) {
      expect(recallStoryModeSchema.safeParse(mode).success).toBe(true);
    }
    expect(registry.ids()).not.toContain('session_history_read');
    expect(registry.getPublic('session_history_read')).toBeUndefined();
    for (const mode of ['writing_rules', 'world_sim']) {
      expect(inspectWorldModeSchema.safeParse(mode).success).toBe(true);
    }
    for (const mode of ['overview', 'episodes', 'decisions']) {
      expect(inspectPlotModeSchema.safeParse(mode).success).toBe(true);
    }
    for (const mode of ['catalog', 'read']) {
      expect(searchCraftModeSchema.safeParse(mode).success).toBe(true);
    }

    // 6 大统一门面 + Wave 2 新增工具均须注册且 schema 顶层纯 object、零 allOf
    const toolsToCheck = [
      ...UNIFIED_RETRIEVAL_TOOL_IDS,
      'sync_chapter_state',
      'review_existing_chapter',
      'relationship_graph_apply',
    ];
    for (const toolId of toolsToCheck) {
      const tool = registry.get(toolId);
      expect(tool, `tool "${toolId}" must be registered`).toBeDefined();
      const jsonSchema = toolInputJsonSchema(tool!.parameters);
      expect(jsonSchema.type, `tool "${toolId}" top-level JSON schema must be object`).toBe(
        'object',
      );
      expect(
        jsonSchema.allOf,
        `tool "${toolId}" top-level JSON schema must not emit allOf`,
      ).toBeUndefined();
    }

    // 工具权限归类红线
    expect(classifyTool('sync_chapter_state')).toBe('write');
    expect(classifyTool('relationship_graph_apply')).toBe('write');
    expect(classifyTool('review_existing_chapter')).toBe('read');
  });

  it('3. adjudicator / adjudicator-agent is banned from M2_SPECIALIST_LOOP_ROLES and locked to strict oneshot', () => {
    const loopRoles = M2_SPECIALIST_LOOP_ROLES as readonly string[];
    expect(loopRoles).not.toContain('adjudicator');
    expect(loopRoles).not.toContain('adjudicator-agent');

    const oneshotRoles = M2_STRICT_ONESHOT_ROLES as readonly string[];
    expect(oneshotRoles).toContain('adjudicator');
    expect(isStrictOneshotRole('adjudicator')).toBe(true);
    expect(isStrictOneshotRole('adjudicator-agent')).toBe(true);
  });

  it('4. execution and auto permission modes are equivalent for direct Director / E9 writes, while readonly/discussion/suggest are blocked', () => {
    expect(isAuthorizedDirectWriteMode('execution')).toBe(true);
    expect(isAuthorizedDirectWriteMode('auto')).toBe(true);
    expect(isAuthorizedDirectWriteMode('readonly')).toBe(false);
    expect(isAuthorizedDirectWriteMode('discussion')).toBe(false);
    expect(isAuthorizedDirectWriteMode('suggest')).toBe(false);
    expect(isAuthorizedDirectWriteMode(undefined)).toBe(false);
  });

  it('5. relationship_graph enters loadChainProjectInput & projects character_graph_edges + E1 relational bridge uses relationship_graph_apply', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-contract-rel-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'novel:',
        '  title: 测试书',
        '  chapters: []',
        'asset_cards:',
        '  - id: card-a',
        '    type: character',
        '    name: 林渊',
        '  - id: card-b',
        '    type: character',
        '    name: 苏晚',
        'relationship_graph:',
        '  nodes:',
        '    - id: node-a',
        '      assetCardId: card-a',
        '      label: 林渊',
        '      type: character',
        '    - id: node-b',
        '      assetCardId: card-b',
        '      label: 苏晚',
        '      type: character',
        '  edges:',
        '    - id: edge-1',
        '      from: node-a',
        '      to: node-b',
        '      relationType: alliance',
        '      label: 暗中结盟',
        '      polarity: positive',
        '      sourceRefs: ["ep-1"]',
      ].join('\n'),
      'utf8',
    );

    const loaded = await loadChainProjectInput(dir);
    expect(loaded.relationship_graph?.edges).toHaveLength(1);
    expect(loaded.relationship_graph?.edges[0]?.label).toBe('暗中结盟');

    const projected = projectCharacterGraphEdges(loaded.relationship_graph);
    expect(projected).toEqual([
      expect.objectContaining({
        edgeId: 'edge-1',
        from: 'card-a',
        to: 'card-b',
        fromActorId: 'card-a',
        toActorId: 'card-b',
        relationType: 'alliance',
        source: 'relationship_graph',
      }),
    ]);

    const actions = extractRelationalGraphActionsFromWrites(
      [
        {
          sliceId: 'ep-2:2',
          episodeId: 'ep-2',
          storyTime: 2,
          title: '反目成仇',
          subjects: [
            {
              id: 'character:lin-yuan',
              type: 'character',
              name: '林渊',
              sourceCardId: 'card-a',
              firstSeenStoryTime: 2,
            },
            {
              id: 'character:su-wan',
              type: 'character',
              name: '苏晚',
              sourceCardId: 'card-b',
              firstSeenStoryTime: 2,
            },
          ],
          patches: [
            {
              subjectId: 'character:lin-yuan',
              axis: 'relational',
              path: '/relationship/character:su-wan',
              op: 'replace',
              value: '反目敌对',
              summary: '二人决裂',
            },
          ],
        },
      ],
      'ep-2',
      {
        existingGraph: loaded.relationship_graph as RelationshipGraph,
      },
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.op).toBe('update_edge');
    if (actions[0]?.op === 'update_edge') {
      expect(actions[0].edgeId).toBe('edge-1');
      expect(actions[0].patch.relationType).toBe('rivalry');
      expect(actions[0].patch.sourceRefs).toContain('ep-2');
    }
  });

  it('6. promise_registry.arrangements merges with beats in compilePromiseTasks (deduped, preserving planned semantics)', () => {
    const registryData: PromiseRegistry = {
      promises: [
        {
          id: 'p-1',
          title: '青铜钥匙秘密',
          description: '钥匙可打开地宫',
          category: 'mystery',
          status: 'open',
          autoFulfill: true,
        },
        {
          id: 'p-2',
          title: '师兄背叛伏笔',
          description: '暗中勾结外敌',
          category: 'character_secret',
          status: 'open',
          autoFulfill: true,
        },
      ],
      beats: [
        {
          id: 'b-1',
          promiseId: 'p-1',
          sceneRef: 'sc-1',
          episodeId: 'ep-3',
          kind: 'advance',
          note: '从密信中发现线索',
        },
      ],
      arrangements: [
        // 与 beats 同 (p-1, sc-1) 应去重不重复产出
        {
          id: 'arr-dup',
          promiseId: 'p-1',
          episodeId: 'ep-3',
          sceneRef: 'sc-1',
          kind: 'advance',
          note: '重复安排',
        },
        // 仅在 UI 伏笔台 arrangements 中安排的新伏笔任务应被合并进来并保留计划态语义
        {
          id: 'arr-new',
          promiseId: 'p-2',
          episodeId: 'ep-3',
          sceneRef: 'sc-2',
          kind: 'payoff',
          note: '大殿揭穿真相',
        },
      ],
    };

    const tasks = compilePromiseTasks(registryData, 'ep-3', new Set(['sc-1', 'sc-2']));
    expect(tasks).toHaveLength(2);
    expect(tasks.map((t) => t.promiseId).sort()).toEqual(['p-1', 'p-2']);
    const plannedTask = tasks.find((t) => t.promiseId === 'p-2');
    expect(plannedTask?.beatKind).toBe('payoff');
    expect(plannedTask?.note).toContain('计划态安排');
    expect(plannedTask?.note).toContain('大殿揭穿真相');
  });

  it('7. 1A missing scene_graph gate: zero auto-ep-scene-* in write-chapter.ts and default blocks honestly', async () => {
    const writeChapterSrc = readFileSync(
      path.resolve(__dirname, '../src/tool/write-chapter.ts'),
      'utf8',
    );
    expect(writeChapterSrc).not.toContain('auto-ep-scene-');

    const dir = mkdtempSync(path.join(tmpdir(), 'closure-contract-1a-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'novel:',
        '  title: 无分场测试书',
        '  chapters: []',
        'episode_outlines:',
        '  - id: ep-1',
        '    index: 0',
        '    title: 第一集',
        '    summary: 主角踏入宗门大殿接受试炼。',
        '    status: planned',
        'asset_cards:',
        '  - id: char-1',
        '    type: character',
        '    name: 陈安',
        '    tags: ["主角"]',
      ].join('\n'),
      'utf8',
    );

    let chainRan = false;
    const res = await writeChapterTool.execute(
      { episodeId: 'ep-1', goal: '完成开篇试炼' },
      {
        projectPath: dir,
        sessionId: 'test-1a-session',
        abort: new AbortController().signal,
        nativeTurnReference: {
          parentSessionId: 'test-1a-session',
          turnId: 'turn-1',
          toolCallId: 'tc-1',
        } as never,
        skillExecutor: {
          resolveNativeReadContext: async () => ({
            status: 'qualified',
            context: {
              h: { kind: 'whole-book-author-plan' },
              pov: { kind: 'author' },
              t: { kind: 'unknown' },
            },
          }),
          runChapterChain: async () => {
            chainRan = true;
            return {
              status: 'completed',
              errors: [],
            };
          },
        } as never,
      },
    );
    expect(chainRan).toBe(false);
    const meta = (res.metadata ?? {}) as Record<string, unknown>;
    expect(meta.type).toBe('prewrite-readiness-blocked');
    expect(res.output).toContain('scene_graph_update');
  });

  it('8. Planning loop Pass 1 -> Pass 2 unchanged structural fingerprint early-exits without burning Pass 2 brief-reviewer', async () => {
    let compilerRuns = 0;
    let reviewerRuns = 0;

    const chain: ChainNodeDef[] = [
      {
        id: 'brief-compiler-node',
        node: {
          contract: {
            nodeId: 'brief-compiler-node',
            displayName: 'Mock Brief Compiler',
            role: 'brief-compiler',
            requiredArtifactKeys: [],
            producedArtifactKeys: ['chapter_brief'],
          },
          async run() {
            compilerRuns += 1;
            return {
              stateKey: 'chapter_brief',
              artifact: {
                goal: '主角潜入地库取回密令',
                pov: { id: 'char-1', name: '陈安' },
                plotPoints: [{ id: 'pp-1', summary: '潜入地库' }],
                promiseTasks: [{ promiseId: 'p-1', action: 'advance', title: '密令伏笔' }],
                // 即使 Pass 2 追加了 doNotWrite，核心结构指纹仍不变 -> 必须早退
                doNotWrite:
                  compilerRuns === 1 ? ['别剧透幕后黑手'] : ['别剧透幕后黑手', '补充禁写提示'],
              },
            };
          },
        },
      },
      {
        id: 'brief-reviewer-node',
        node: {
          contract: {
            nodeId: 'brief-reviewer-node',
            displayName: 'Mock Brief Reviewer',
            role: 'brief-reviewer',
            requiredArtifactKeys: ['chapter_brief'],
            producedArtifactKeys: ['plan_review'],
          },
          async run() {
            reviewerRuns += 1;
            return {
              stateKey: 'plan_review',
              artifact: {
                verdict: 'revise',
                summary: 'Pass 1 发现核心结构缺口',
                findings: [{ dimension: 'plot', severity: 'hard', note: '缺少中段阻碍' }],
              },
            };
          },
        },
      },
    ];

    // 校验指纹函数确实忽略 doNotWrite 差异
    const fp1 = planBriefStructuralFingerprint({
      artifacts: {
        chapter_brief: {
          goal: 'A',
          pov: 'char-1',
          plotPoints: ['x'],
          promiseTasks: [],
          doNotWrite: ['n1'],
        },
      },
    });
    const fp2 = planBriefStructuralFingerprint({
      artifacts: {
        chapter_brief: {
          goal: 'A',
          pov: 'char-1',
          plotPoints: ['x'],
          promiseTasks: [],
          doNotWrite: ['n1', 'n2'],
        },
      },
    });
    expect(fp1).toBe(fp2);

    const snapshot = await runChain(
      {
        chain,
        initialArtifacts: {},
        requirement: 'ep-1',
        loops: [{ from: 'brief-compiler-node', through: 'brief-reviewer-node', cap: 2 }],
      },
      {
        generate: async () => ({ content: '', toolCalls: [] }),
        sessionContext: { id: 's-plan-early', projectPath: tmpdir(), mode: 'write' } as never,
        signal: new AbortController().signal,
      },
    );

    expect(compilerRuns).toBe(2);
    expect(reviewerRuns).toBe(1); // Pass 2 未白烧 brief-reviewer LLM！
    expect(snapshot.status).toBe('paused');
    expect(snapshot.escalatePause).toBe(true);
    const planReview = snapshot.artifacts['plan_review'] as {
      verdict?: string;
      earlyExited?: boolean;
    };
    expect(planReview?.verdict).toBe('escalate');
    expect(planReview?.earlyExited).toBe(true);
  });

  it('9. 2A staleChapters session state note renders sync_chapter_state reminder', () => {
    const note = buildSessionStateSnapshot({
      projectPath: 'c:/tmp/demo',
      staleChapters: [
        {
          chapterId: 'ch-0003',
          episodeId: 'ep-3',
          chapterTitle: '第三章 暗潮涌动',
          reason: 'manual_edit',
          updatedAt: '2026-11-23T12:00:00Z',
        },
      ],
    });
    expect(note).toContain('ch-0003');
    expect(note).toContain('sync_chapter_state');
  });

  it('10. auditRescue eliminates contextless 喘息 false positives and removes offline romance cliché fallback templates', async () => {
    // 良性运动/孤立「喘息」不误报
    expect(isBenignBreathContext('他在跑道冲刺三圈后扶着膝盖微微喘息。')).toBe(true);
    expect(isBenignBreathContext('大战过后众人终于获得片刻喘息。')).toBe(true);
    // 亲密语境「喘息」仍拦截
    expect(isBenignBreathContext('她窝在怀里，颈侧泛着潮红，发出一声细碎喘息。')).toBe(false);

    const benignHits = await scanPlatformAuditRedlines('他在跑道冲刺三圈后扶着膝盖微微喘息。');
    expect(benignHits).toHaveLength(0);

    const sensualHits = await scanPlatformAuditRedlines(
      '她窝在怀里，颈侧泛着潮红，发出一声细碎喘息。',
    );
    expect(sensualHits.length).toBeGreaterThan(0);

    // LLM 不可用时绝不灌入硬编码离线言情套话，显式返回需手动/重试提示
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-contract-rescue-'));
    tempDirs.push(dir);
    const rescueOut = await runAuditRescue(
      {
        projectPath: dir,
        chapterId: 'ch_test',
        platformHitKeywords: [],
        manualRanges: [],
        preserveWordCount: true,
        strictnessLevel: 'standard_platform',
        preferredStrategy: 'imagery_metaphor',
      },
      {
        chapterText:
          '安全开篇。\n夜深露重，两人肉体交缠难舍难分，指尖顺着大腿内侧摩挲。\n安全结尾。',
        saveSnapshot: false,
      },
    );
    expect(rescueOut.anchors).toHaveLength(1);
    expect(rescueOut.candidates).toHaveLength(0);
    expect(rescueOut.manualInterventionRequired).toBe(true);
    expect(rescueOut.manualInterventionNotice).toBeTruthy();
  });

  it('11. search_craft(catalog/read) delegates to internal Shell craft_catalog_read / craft_doc_read with Fail-Closed sanitization and zero top-level scatter tools', async () => {
    expect(registry.get('craft_catalog_read')).toBeUndefined();
    expect(registry.get('craft_doc_read')).toBeUndefined();
    expect(registry.get('project_structured_read')).toBeUndefined();

    const calls: Array<{ toolId: string; params: unknown }> = [];
    setExecuteToolFn(async (toolId, params) => {
      calls.push({ toolId, params });
      if (toolId === 'craft_catalog_read') {
        return {
          title: 'craft_catalog_read',
          output: '## 手艺指南目录\n- doc-pacing (pacing-basics) 节奏基础 [zh-CN]',
          metadata: { ok: true, count: 1 },
        };
      }
      if (toolId === 'craft_doc_read') {
        return {
          title: 'craft_doc_read',
          output:
            '# 节奏基础\n全龄可见段落。\n\n<!-- ADULT_ONLY -->\n成人限定段落。\n<!-- /ADULT_ONLY -->',
          metadata: { ok: true, found: true, slug: 'pacing-basics' },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    try {
      const searchCraft = registry.get('search_craft')!;
      const baseCtx = {
        sessionId: 'contract-craft-test',
        projectPath: 'C:/tmp/demo',
        abort: new AbortController().signal,
      };

      const catalogRes = await searchCraft.execute(
        { mode: 'catalog', craftType: '节奏', locale: 'zh-CN', limit: 20 },
        baseCtx,
      );
      expect(catalogRes.metadata?.ok).toBe(true);
      expect(catalogRes.output).toContain('pacing-basics');
      expect(calls[0]).toEqual({
        toolId: 'craft_catalog_read',
        params: { craftType: '节奏', locale: 'zh-CN', limit: 20 },
      });

      const missingSelector = await searchCraft.execute({ mode: 'read' }, baseCtx);
      expect(missingSelector.metadata?.ok).toBe(false);
      expect(missingSelector.metadata?.reason).toBe('missing-craft-doc-selector');

      // 无 readContext 时必须 Fail-Closed 剥离 ADULT_ONLY 块
      const readRes = await searchCraft.execute(
        { mode: 'read', slug: 'pacing-basics', locale: 'zh-CN' },
        baseCtx,
      );
      expect(readRes.metadata?.ok).toBe(true);
      expect(readRes.output).toContain('全龄可见段落');
      expect(readRes.output).not.toContain('成人限定段落');
      expect(calls[1]).toEqual({
        toolId: 'craft_doc_read',
        params: { slug: 'pacing-basics', locale: 'zh-CN' },
      });

      // 0-chapter cold-start unavailable (ancestor-unavailable) MUST pass through static craft queries
      // and degrade project terms/canon cleanly in mode='all', while keeping source-changed fail-closed
      const coldStartUnavailableCtx = {
        ...baseCtx,
        readContext: {
          pov: { kind: 'author' },
          h: { kind: 'unavailable', reason: 'ancestor-unavailable' },
          t: { kind: 'unknown', reason: 'cold-start' },
        } as never,
      };
      const coldCatalog = await searchCraft.execute(
        { mode: 'catalog', limit: 10 },
        coldStartUnavailableCtx,
      );
      expect(coldCatalog.metadata?.ok).toBe(true);
      const coldRead = await searchCraft.execute(
        { mode: 'read', docId: 'pacing-basics' },
        coldStartUnavailableCtx,
      );
      expect(coldRead.metadata?.ok).toBe(true);
      expect(coldRead.output).not.toContain('成人限定段落');

      setExecuteToolFn(async (toolId) => {
        if (toolId === 'query_craft') {
          return {
            title: 'query_craft',
            output: '## 黄金三章双拍复合指南\n内置参考命中',
            metadata: { ok: true, count: 1, hits: [{ craftId: 'skillref:opening/01' }] },
          };
        }
        return {
          title: toolId,
          output: '0 章冷启动无正文范围',
          metadata: {
            ok: false,
            reason: 'read-context-unavailable:ancestor-unavailable',
            readContextStatus: 'unavailable',
            coldStartNoChapters: true,
          },
        };
      });
      const coldAll = await searchCraft.execute(
        { mode: 'all', query: '双拍复合' },
        coldStartUnavailableCtx,
      );
      expect(coldAll.metadata?.ok).toBe(true);
      expect(coldAll.metadata?.coldStartStaticDegraded).toBe(true);
      expect(coldAll.output).toContain('黄金三章双拍复合指南');
      expect(coldAll.output).toContain('0 章冷启动静态降级');

      // source-changed MUST fail closed immediately on search_craft
      const driftCtx = {
        ...baseCtx,
        readContext: {
          pov: { kind: 'author' },
          h: { kind: 'unavailable', reason: 'source-changed' },
          t: { kind: 'unknown', reason: 'drift' },
        } as never,
      };
      const driftCatalog = await searchCraft.execute({ mode: 'catalog' }, driftCtx);
      expect(driftCatalog.metadata).toMatchObject({
        ok: false,
        reason: 'read-context-unavailable:source-changed',
        sourceChanged: true,
      });

      // >0 chapter scopePending (coldStartNoChapters: false) MUST NOT mislabel as 0-chapter cold-start static degradation
      setExecuteToolFn(async (toolId) => {
        if (toolId === 'query_craft') {
          return {
            title: 'query_craft',
            output: '## 黄金三章双拍复合指南\n内置参考命中',
            metadata: { ok: true, count: 1, hits: [{ craftId: 'skillref:opening/01' }] },
          };
        }
        return {
          title: toolId,
          output: '本次阅读范围尚未确定，请通过作者问题选择目标章。',
          metadata: {
            ok: false,
            reason: 'read-context-unavailable:ancestor-unavailable',
            readContextStatus: 'unavailable',
            coldStartNoChapters: false,
            scopePending: true,
          },
        };
      });
      const scopePendingAll = await searchCraft.execute(
        { mode: 'all', query: '双拍复合' },
        coldStartUnavailableCtx,
      );
      expect(scopePendingAll.metadata?.coldStartStaticDegraded).toBeUndefined();
      expect(scopePendingAll.output).not.toContain('0 章冷启动静态降级');
      expect(scopePendingAll.output).toContain('本次阅读范围尚未确定');

      // Non-author POV (character / reader) MUST be rejected across all search_craft modes
      // even when h.kind === 'unavailable' (POV check runs before allowColdStartStatic bypass)
      for (const pov of [{ kind: 'character', subjectId: 'c1' }, { kind: 'reader' }] as const) {
        for (const h of [
          { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
          { kind: 'unavailable', reason: 'ancestor-unavailable' },
        ] as const) {
          const nonAuthorCtx = {
            ...baseCtx,
            readContext: { pov, h, t: { kind: 'unknown', reason: 'test' } } as never,
          };
          for (const req of [
            { mode: 'catalog' as const },
            { mode: 'read' as const, docId: 'pacing-basics' },
            { mode: 'craft' as const, query: '节奏' },
            { mode: 'terms' as const, query: '节奏' },
            { mode: 'canon' as const, query: '设定' },
            { mode: 'all' as const, query: '节奏' },
          ]) {
            const denied = await searchCraft.execute(req, nonAuthorCtx);
            expect(denied.metadata).toMatchObject({
              ok: false,
              reason: 'read-context-pov-restricted',
              readContextStatus: 'restricted',
              pov: pov.kind,
            });
          }
        }
      }
    } finally {
      setExecuteToolFn(undefined);
    }
  });

  it('12. sanitizeOutputForNativeReadContext & boundedAllowedEpisodeIdSet enforce strict Fail-Closed semantics', () => {
    const sample =
      '正常公开正文。\n\n<!-- ADULT_ONLY -->\n仅成人轨可见内容。\n<!-- /ADULT_ONLY -->';

    // readContext 缺失（普通 Leader 对话 Agent 侧）默认 Fail-Closed 剥离 ADULT_ONLY
    const strippedWhenUndefined = sanitizeOutputForNativeReadContext(sample, undefined);
    expect(strippedWhenUndefined).toContain('正常公开正文');
    expect(strippedWhenUndefined).not.toContain('仅成人轨可见内容');

    // readContext 未显式 allowAdult === true 仍剥离
    const strippedWhenImplicit = sanitizeOutputForNativeReadContext(sample, {
      pov: { kind: 'author' },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'unknown', reason: 'none' },
    } as never);
    expect(strippedWhenImplicit).not.toContain('仅成人轨可见内容');

    // 仅显式 allowAdult === true 放行
    const keptWhenExplicitAllow = sanitizeOutputForNativeReadContext(sample, {
      pov: { kind: 'author' },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'unknown', reason: 'none' },
      allowAdult: true,
    } as never);
    expect(keptWhenExplicitAllow).toContain('仅成人轨可见内容');

    // P2-10：chapter-bounded 且 orderedEpisodeIds 为空时返回空 Set（Fail-Closed），不放开全部，且不放行无 id 集
    const emptyBounded = boundedAllowedEpisodeIdSet({
      pov: { kind: 'author' },
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
      t: { kind: 'unknown', reason: 'none' },
      presentationOrder: { orderedEpisodeIds: [] },
    } as never);
    expect(emptyBounded).toBeInstanceOf(Set);
    expect(emptyBounded?.size).toBe(0);

    const formatted = formatEpisodeOutlines(
      {
        episode_outlines: [
          { title: '无 ID 的未来集', summary: '不该被放行' },
          { id: 'ep-1', title: '第一集', summary: '允许项' },
          { id: 'ep-2', title: '第二集', summary: '未来集' },
        ],
      },
      { allowedEpisodeIds: new Set(['ep-1']) },
    );
    expect(formatted).toContain('第一集');
    expect(formatted).not.toContain('无 ID 的未来集');
    expect(formatted).not.toContain('第二集');
  });

  it('13. toolPolicy treats execution and auto equivalently while keeping readonly/discussion/suggest blocked', () => {
    for (const toolName of [
      'write_file',
      'sync_chapter_state',
      'relationship_graph_apply',
      'scene_graph_update',
    ]) {
      expect(() => assertToolAllowed({ toolName, sessionMode: 'execution' })).not.toThrow();
      expect(() => assertToolAllowed({ toolName, sessionMode: 'auto' })).not.toThrow();
      expect(() => assertToolAllowed({ toolName, sessionMode: 'readonly' })).toThrow();
      expect(() => assertToolAllowed({ toolName, sessionMode: 'discussion' })).toThrow();
      expect(() => assertToolAllowed({ toolName, sessionMode: 'suggest' })).toThrow();
    }
    expect(
      normalizeWorkbenchWriteParameters('scene_graph_update', { actions: [] }, 'execution'),
    ).toMatchObject({
      autoApply: true,
    });
    expect(
      normalizeWorkbenchWriteParameters('scene_graph_update', { actions: [] }, 'auto'),
    ).toMatchObject({
      autoApply: true,
    });
    expect(
      normalizeWorkbenchWriteParameters(
        'scene_graph_update',
        { actions: [], autoApply: true },
        'auto',
        'suggest',
      ),
    ).toMatchObject({
      autoApply: false,
    });
    expect(stricterMode('auto', 'execution')).toBe('auto');
    expect(stricterMode('execution', 'auto')).toBe('execution');
    expect(stricterMode('auto', 'readonly')).toBe('readonly');
  });

  it('14. reader-audit is locked to strict oneshot with real YAML prompt, planBriefStructuralFingerprint tracks infoControl & characterProgressions, and chapterSchema preserves derivationStale', async () => {
    const oneshotRoles = M2_STRICT_ONESHOT_ROLES as readonly string[];
    expect(oneshotRoles).toContain('reader-audit');
    expect(oneshotRoles).toContain('reader-audit-agent');
    expect(isStrictOneshotRole('reader-audit')).toBe(true);
    expect(isStrictOneshotRole('reader-audit-agent')).toBe(true);

    const prompt = await loadAgentPrompt('reader-audit');
    expect(prompt.system.trim().length).toBeGreaterThan(20);
    expect(prompt.userTemplate).toContain('{{draftText}}');
    expect(prompt.userTemplate).toContain('{{lintReport}}');

    // P2-9：修改 infoControl 或 characterProgressions 必须改变指纹，不误杀 Pass 2 修订
    const baseBrief = {
      goal: '潜入密室',
      pov: 'char-1',
      plotPoints: [{ id: 'pp-1', summary: '潜入' }],
      promiseTasks: [],
      infoControl: { mustReveal: ['线索A'], mustHide: ['真相B'] },
      characterProgressions: [{ characterId: 'char-1', from: '怀疑', to: '确认' }],
    };
    const fpBase = planBriefStructuralFingerprint({ artifacts: { chapter_brief: baseBrief } });
    const fpInfoChanged = planBriefStructuralFingerprint({
      artifacts: {
        chapter_brief: {
          ...baseBrief,
          infoControl: { mustReveal: ['线索A', '线索C'], mustHide: ['真相B'], hintOnly: ['暗线D'] },
        },
      },
    });
    const fpCharChanged = planBriefStructuralFingerprint({
      artifacts: {
        chapter_brief: {
          ...baseBrief,
          characterProgressions: [{ characterId: 'char-1', from: '怀疑', to: '决裂' }],
        },
      },
    });
    expect(fpInfoChanged).not.toBe(fpBase);
    expect(fpCharChanged).not.toBe(fpBase);

    // P1-6 shared-contracts 协同：chapterSchema 保留 derivationStale
    const parsedChapter = chapterSchema.parse({
      id: 'ch-0001',
      title: '第一章',
      sort_order: 0,
      derivationStale: true,
    });
    expect(parsedChapter.derivationStale).toBe(true);
  });

  it('15. P0-03 locked card guard blocks agent_tool same-batch set_card_lock(false) + update/remove and full_card downgrade', () => {
    const lockedCoreCard: AssetCard = {
      id: 'char-hero',
      type: 'character',
      name: '东海帝皇',
      tags: ['主角'],
      locked: true,
      lockScope: 'core_identity',
      status: 'active',
    } as AssetCard;
    const lockedFullCard: AssetCard = {
      id: 'char-mentor',
      type: 'character',
      name: '鲁道夫象征',
      tags: ['导师'],
      locked: true,
      lockScope: 'full_card',
      status: 'active',
    } as AssetCard;

    // agent_tool 企图同批先解锁再改名/删卡 -> 必须双双拦截，原卡锁态与核心字段纹丝不动
    const attackRes = applyAssetCardActionsWithGuard(
      [lockedCoreCard, lockedFullCard],
      [
        { op: 'set_card_lock', cardId: 'char-hero', locked: false },
        { op: 'update_card', cardId: 'char-hero', patch: { name: '篡改名' } },
        { op: 'set_card_lock', cardId: 'char-mentor', locked: true, lockScope: 'core_identity' },
        { op: 'remove_card', cardId: 'char-mentor' },
      ],
      { actor: 'agent_tool' },
    );
    expect(attackRes.hasBlocked).toBe(true);
    expect(attackRes.blocked.filter((b) => b.op === 'set_card_lock')).toHaveLength(2);
    expect(attackRes.blocked.some((b) => b.op === 'update_card' && b.cardId === 'char-hero')).toBe(
      true,
    );
    expect(
      attackRes.blocked.some((b) => b.op === 'remove_card' && b.cardId === 'char-mentor'),
    ).toBe(true);
    expect(attackRes.cards.find((c) => c.id === 'char-hero')?.name).toBe('东海帝皇');
    expect(attackRes.cards.find((c) => c.id === 'char-hero')?.locked).toBe(true);
    expect(attackRes.cards.find((c) => c.id === 'char-mentor')?.lockScope).toBe('full_card');

    // 作者 UI（author_ui）仍可合法解锁
    const authorRes = applyAssetCardActionsWithGuard(
      [lockedCoreCard],
      [{ op: 'set_card_lock', cardId: 'char-hero', locked: false }],
      { actor: 'author_ui' },
    );
    expect(authorRes.hasBlocked).toBe(false);
    expect(authorRes.cards[0]?.locked).toBe(false);
  });

  it('16. P0-04 workbench remediation includes asset_cards_update + field:asset_cards, description matches toolIds/goal, and skeleton valve aligns with write-chapter', () => {
    expect(WRITE_CHAPTER_PREWRITE_REMEDIATION_TOOLS).toContain('asset_cards_update');

    const normalized = normalizeWorkbenchScopeForRequest({
      taskId: 'task-ch1',
      goal: '补齐主角卡与分场并写第 1 章',
      targets: [{ domain: 'chapter', id: 'ch-0001' }],
      toolIds: ['write_chapter'],
      termination: { kind: 'task', taskId: 'task-ch1' },
    });
    expect(normalized.toolIds).toContain('asset_cards_update');
    expect(normalized.targets).toContainEqual({ domain: 'field', id: 'asset_cards' });

    // workbench_request_execution 工具描述必须列出 toolIds 与 goal，不得再误写 tools
    expect(workbenchRequestExecutionTool.description).toContain('toolIds');
    expect(workbenchRequestExecutionTool.description).toContain('goal');
    expect(workbenchRequestExecutionTool.description).not.toContain(
      '{ taskId, targets, tools, termination }',
    );

    // P0-04: PreWriteReadinessValve 在默认非骨架下严格拦截无分场；显式 skeleton 或 skipReadinessValve=true 放行并带降级提示
    const baseValveInput = {
      targetEpisodeId: 'ep-1',
      creativeBrief: { rawRequirement: '少年逆袭', genre: '玄幻', tone: '热血' },
      outlineV2: {
        central_conflict: '宗门倾轧',
        main_goal: '登顶大道',
        phases: [{ id: 'p-1', title: '第一卷', goal: '立足外门' }],
      },
      episodeOutlines: [
        {
          id: 'ep-1',
          index: 0,
          title: '第一集',
          summary: '主角踏入山门接受考核。',
          status: 'planned' as const,
        },
      ],
      assetCards: [
        {
          id: 'char-1',
          type: 'character' as const,
          name: '陈安',
          characterTier: 'S' as const,
          basics: { functionalRole: '主角' },
          appearance: { visualSignature: '旧布衣袖口藏着缺口短匕' },
          personality: { surface: '沉默隐忍', innerTruth: '步步为营讨回公道' },
          desireAndBottomline: {
            coreDesire: '查明师门灭口真相并登顶大道',
            coreFear: '连累仅存同门',
            oocAnchors: ['绝不为虚名出卖同伴'],
          },
          voice: { speechStyle: '言简意赅，少用虚词', behaviorStyle: '开口前习惯先扫视退路' },
          background: { keyPastEvents: ['外门考核前夜师兄神秘失踪'] },
          soulCraft: {
            readerHook: '沉默外门杂役暗藏狠辣算计',
            humanNoise: '每次撒谎前会无意识摩挲袖口线头',
            arcType: 'positive',
          },
          tags: ['主角'],
          status: 'active' as const,
        } as AssetCard,
      ],
      chapterBrief: { goal: '完成入门试炼' },
      writingRulesInitialized: true,
    };

    const defaultValve = evaluatePreWriteReadinessValve(baseValveInput);
    expect(defaultValve.passed).toBe(false);
    expect(defaultValve.failedChecks.some((c) => c.checkId === 'plot.episode_scenes')).toBe(true);

    const skeletonValve = evaluatePreWriteReadinessValve({
      ...baseValveInput,
      outlineDepth: 'skeleton',
    });
    const skeletonSceneCheck = skeletonValve.checks.find(
      (c) => c.checkId === 'plot.episode_scenes',
    );
    expect(skeletonSceneCheck?.passed).toBe(true);
    expect(skeletonSceneCheck?.summaryZh).toContain('当前处于骨架/无分场降级模式');
    expect(skeletonValve.passed).toBe(true);

    const skipValve = evaluatePreWriteReadinessValve({
      ...baseValveInput,
      skipReadinessValve: true,
    });
    const skipSceneCheck = skipValve.checks.find((c) => c.checkId === 'plot.episode_scenes');
    expect(skipSceneCheck?.passed).toBe(true);
    expect(skipSceneCheck?.summaryZh).toContain('当前处于骨架/无分场降级模式');
    expect(skipValve.passed).toBe(true);
  });

  it('17. P1-13 dispatch_council_member uses resolveCouncilMemberAllowedTools() and formats plan prompt without raw English method slug', async () => {
    const councilSrc = readFileSync(
      path.resolve(__dirname, '../src/tool/dispatch-council.ts'),
      'utf8',
    );
    expect(councilSrc).toMatch(/allowedTools:\s*resolveCouncilMemberAllowedTools\(\)/);
    expect(councilSrc).not.toMatch(/allowedTools:\s*\[\.\.\.COUNCIL_MEMBER_ALLOWED_TOOLS\]/);

    const resolved = resolveCouncilMemberAllowedTools();
    if (registry.get('query_world_tables')) {
      expect(resolved).toContain('query_world_tables');
    }
    if (registry.get('card_schema_read')) {
      expect(resolved).toContain('card_schema_read');
    }

    let capturedAllowedTools: string[] | undefined;
    await dispatchCouncilMemberTool.execute(
      {
        plan: {
          projectPath: 'c:/tmp/demo',
          sessionId: 's-1',
          conversationId: '1',
          id: 'plan-1',
          entryId: '1',
          sha256: 'a'.repeat(64),
        },
        memberId: 'm-1',
      },
      {
        sessionId: 's-1',
        projectPath: 'c:/tmp/demo',
        abort: new AbortController().signal,
        nativeTurnReference: { toolOccurrence: 'occ-1' } as never,
        skillExecutor: {
          runAgentWithExplicitSystem: async (_sid, _role, _vars, opts) => {
            capturedAllowedTools = opts.allowedTools ? [...opts.allowedTools] : undefined;
            return {
              content: '评议完成',
              terminal: { status: 'completed', content: '评议完成' },
            } as never;
          },
        } as never,
      },
    );
    expect(capturedAllowedTools).toEqual(resolved);

    const rendered = formatDiscussionPlanPrompt({
      ref: {
        projectPath: 'c:/tmp/demo',
        sessionId: 's-1',
        conversationId: '1',
        id: 'plan-1',
        entryId: '1',
        sha256: 'a'.repeat(64),
      },
      topic: '第一卷收尾节奏讨论',
      objective: '确定高潮冲突安排',
      method: 'adversarial_debate',
      round: 1,
      maxRounds: 12,
      members: [
        {
          id: 'm-1',
          perspective: '剧情架构师',
          instruction: '审视主线张力',
          modelRef: { keyId: 'k-1', modelId: 'gemini-4-neon-xhigh' },
        },
      ],
      admission: 'proposed',
      claimedMemberIds: [],
    });
    expect(rendered).not.toContain('adversarial_debate');
    expect(rendered).not.toContain('gemini-4-neon-xhigh');
    expect(rendered).toContain('对抗性辩论');
  });

  it('18. P0-08 delete impact scanners and cascade cleanup helpers catch and clean cross-module dangling refs', () => {
    const snapshot = {
      episode_outlines: [
        {
          id: 'ep-1',
          index: 0,
          title: '第一集',
          character_progressions: [{ characterId: 'card-a', from: '弱', to: '强' }],
        },
        { id: 'ep-2', index: 1, title: '第二集', dependsOn: ['ep-1'] },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-1',
            title: '开篇',
            episodeId: 'ep-1',
            assetRefs: ['card-a'],
            timePlanRef: { planId: 'plan-1' },
          },
          { id: 'sc-2', title: '后续', episodeId: 'ep-2', assetRefs: ['card-a'] },
        ],
        edges: [{ id: 'e-1', from: 'sc-1', to: 'sc-2', type: 'CAUSAL' }],
        lines: [{ id: 'l-1', name: '主线', convergence_target: 'sc-1' }],
        narrativeTime: {
          workId: 'w-1',
          revision: '1',
          calendars: [],
          anchors: [],
          plans: [
            { planId: 'plan-1', revision: '1', kind: 'point', provenance: { kind: 'author-plan' } },
          ],
        },
      },
      promise_registry: {
        promises: [
          { id: 'p-1', title: '伏笔A', deadlineEpisodeId: 'ep-1', related_asset_ids: ['card-a'] },
        ],
        arrangements: [{ id: 'arr-1', promiseId: 'p-1', episodeId: 'ep-1', sceneRef: 'sc-1' }],
        beats: [{ id: 'b-1', promiseId: 'p-1', episodeId: 'ep-1', sceneRef: 'sc-1' }],
      },
      emotion_curve: {
        points: [{ refId: 'sc-1', characters: [{ characterId: 'card-a' }] }],
      },
      growth_curve: [{ character_id: 'card-a', start_state: '起点', linked_episode_ids: ['ep-1'] }],
      relationship_graph: {
        nodes: [
          { id: 'rn-a', assetCardId: 'card-a', label: 'A' },
          { id: 'rn-b', assetCardId: 'card-b', label: 'B' },
        ],
        edges: [{ id: 're-1', from: 'rn-a', to: 'rn-b', sourceRefs: ['ep-1'] }],
      },
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          episodeRefs: ['ep-1'],
          sceneSpanBindings: [{ sceneId: 'sc-1' }],
        },
      ],
      asset_cards: [
        { id: 'card-a', type: 'character', name: '角色A' },
        { id: 'card-b', type: 'character', name: '角色B' },
      ],
    };

    const epImpact = scanDeleteImpactForEpisode(snapshot, 'ep-1');
    expect(epImpact.counts.scene_graph).toBeGreaterThan(0);
    expect(epImpact.counts.narrativeTimePlans).toBe(1);
    expect(epImpact.counts.promiseArrangements).toBeGreaterThan(0);
    expect(epImpact.counts.emotionCurvePoints).toBe(1);
    expect(epImpact.counts.growthCurve).toBe(1);
    expect(epImpact.counts.relationshipGraph).toBe(1);
    expect(epImpact.counts.chapters).toBe(1);

    const epClean = buildCascadeCleanupForEpisode(snapshot, 'ep-1');
    expect(epClean.removedIds.sceneIds).toEqual(['sc-1']);
    expect(epClean.removedIds.planIds).toEqual(['plan-1']);
    expect((epClean.changedFields.scene_graph as { nodes: unknown[] }).nodes).toHaveLength(1);
    expect(
      (epClean.changedFields.promise_registry as { arrangements: unknown[] }).arrangements,
    ).toHaveLength(0);

    const scImpact = scanDeleteImpactForScene(snapshot, 'sc-1');
    expect(scImpact.counts.narrativeTimePlans).toBe(1);
    expect(scImpact.counts.promiseArrangements).toBe(1);
    const scClean = buildCascadeCleanupForScene(snapshot, 'sc-1');
    expect(scClean.removedIds.edgeIds).toEqual(['e-1']);
    expect(scClean.removedIds.planIds).toEqual(['plan-1']);

    const cardImpact = scanDeleteImpactForCard(snapshot, 'card-a');
    expect(cardImpact.counts.relationshipGraph).toBe(2);
    expect(cardImpact.counts.growthCurve).toBe(1);
    expect(cardImpact.counts.emotionCurvePoints).toBe(1);
    const cardClean = buildCascadeCleanupForCard(snapshot, 'card-a');
    expect(cardClean.removedIds.relationshipEdgeIds).toEqual(['re-1']);
    expect(cardClean.removedIds.growthCurveCharacterIds).toEqual(['card-a']);
  });

  it('19. BUG-P1-03 guardrail: execution/discussion/auto primary Leader tool face leaks ZERO legacy scattered read-only tools', () => {
    const allRegistered = registry.all();
    for (const mode of ['discussion', 'execution', 'auto'] as const) {
      const visibleIds = filterToolsForPolicy({
        tools: allRegistered,
        sessionMode: mode,
        sessionRole: 'primary',
      }).map((t) => t.id);

      // All 6 Wave 6 unified readonly facades must remain present
      for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
        expect(visibleIds, `mode=${mode} must expose unified facade "${facadeId}"`).toContain(
          facadeId,
        );
      }

      // Zero legacy scattered read-only tools may leak back onto the Leader face
      const leaked = visibleIds.filter((id) =>
        (LEGACY_SCATTERED_READ_TOOL_IDS as readonly string[]).includes(id),
      );
      expect(leaked, `mode=${mode} must not leak legacy scattered read tools`).toEqual([]);

      // Specifically guard the 12 tools observed leaking in Wave 9A execution mode
      for (const forbidden of [
        'catalog_entries',
        'get_entry',
        'chapter_list',
        'chapter_read',
        'scene_graph_read',
        'query_promise',
        'query_world_slice',
        'outline_read',
        'query_story',
        'list_files',
        'read_file',
        'project_meta',
      ]) {
        expect(visibleIds).not.toContain(forbidden);
      }
    }

    // Execution mode still exposes authorized write tools; discussion mode hides them
    const execIds = filterToolsForPolicy({
      tools: allRegistered,
      sessionMode: 'execution',
      sessionRole: 'primary',
    }).map((t) => t.id);
    expect(execIds).toContain('scene_graph_update');
    expect(execIds).toContain('write_chapter');
    expect(execIds).toContain('sync_chapter_state');

    const discussIds = filterToolsForPolicy({
      tools: allRegistered,
      sessionMode: 'discussion',
      sessionRole: 'primary',
    }).map((t) => t.id);
    expect(discussIds).not.toContain('scene_graph_update');
    expect(discussIds).not.toContain('sync_chapter_state');
  });

  it('20. W3A/Wave 6B guardrail: all 38 legacy read tools retired from public registry, 6 facades + 8 promoted readonly tools threshold=0, resident MCP schema within 64 KiB budget, and new W3A tools have pure Draft-7 object schemas', () => {
    expect(RETIRED_LEGACY_READ_TOOL_COUNT).toBe(38);
    const publicIds = new Set(registry.ids());
    for (const legacyId of LEGACY_SCATTERED_READ_TOOL_IDS) {
      expect(publicIds.has(legacyId), `retired ${legacyId} must not be public`).toBe(false);
    }
    for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(publicIds.has(facadeId)).toBe(true);
      expect(getToolDisclosureThreshold(facadeId)).toBe(0);
    }
    for (const promotedReadonlyId of [
      'wiki_read',
      'deep_inquiry_read',
      'card_board_consult',
      'parse_document',
      'analyze_image',
      'render_page',
      'query_world_tables',
      'card_schema_read',
    ]) {
      expect(
        publicIds.has(promotedReadonlyId),
        `promoted readonly tool ${promotedReadonlyId} must be public`,
      ).toBe(true);
      expect(
        getToolDisclosureThreshold(promotedReadonlyId),
        `${promotedReadonlyId} must be Level-1 resident`,
      ).toBe(0);
    }

    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.withinBudget).toBe(true);
    expect(surface.totalBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);

    for (const newToolId of ['discover_tools', 'draw_variants', 'safe_entity_rename']) {
      const tool = registry.getPublic(newToolId);
      expect(tool, `${newToolId} must be publicly registered`).toBeDefined();
      const jsonSchema = toolInputJsonSchema(tool!.parameters);
      expect(jsonSchema.type).toBe('object');
      expect(jsonSchema.allOf).toBeUndefined();
    }
    expect(classifyTool('discover_tools')).toBe('read');
    expect(classifyTool('draw_variants')).toBe('diff');
    expect(classifyTool('safe_entity_rename')).toBe('write');
  });
});
