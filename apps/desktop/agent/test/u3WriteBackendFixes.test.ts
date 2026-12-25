import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createDefaultWritingRulesConfig,
  type NativeReadContext,
  type PiNativeOccurrenceContext,
} from '@closure/shared-contracts';
import { evaluatePreWriteReadinessValve } from '@closure/shared-contracts/agent-tools';
import { canonicalJsonString } from '../src/gateway/canonical';
import { executeGrantedTool } from '../src/gateway/dispatch';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway/seam';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import {
  normalizeWorkbenchScopeForRequest,
  WRITE_CHAPTER_PREWRITE_REMEDIATION_TOOLS,
} from '../src/tool/workbench';
import { executeChapterWorkflow } from '../src/tool/write-chapter';
import { buildPreWriteValveRemediationPlan } from '../src/tool/writeChapter/preWriteValveRemediation';
import { collectAgentPreWriteValveInput } from '../src/tool/writeChapter/preWriteValveInput';
import { SHELL_EFFECT_EVIDENCE_ADAPTER, type ToolContext, type ToolDefinition } from '../src/types';

registerBuiltinTools();

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-u3-agent-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ ...createDefaultWritingRulesConfig(), styleConfirmed: true }),
    'utf8',
  );
  return dir;
}

function makeQualifiedReadContext(
  episodeId: string,
  orderedEpisodeIds: string[],
  ordinal: number,
): NativeReadContext {
  return {
    version: 1,
    workId: 'w-u3',
    h: { kind: 'chapter-bounded', targetEpisodeId: episodeId, targetOrdinal: ordinal },
    t: { kind: 'story-time', value: ordinal },
    pov: { kind: 'author' },
    presentationOrder: { orderedEpisodeIds },
    contextSha256: 'a'.repeat(64),
  } as unknown as NativeReadContext;
}

function makeOccurrence(
  toolId: string,
  params: Record<string, unknown>,
): PiNativeOccurrenceContext {
  return {
    operation: {
      projectPath: '/private/u3-proj',
      sessionId: 'sess-u3',
      originalRequestId: 'req-u3-1',
    },
    occurrenceKey: `occ-${toolId}-1`,
    toolId,
    paramsHash: createHash('sha256').update(canonicalJsonString(params)).digest('hex'),
    manifestRevision: 'manifest-u3-v1',
    conversationId: '42',
    requestId: 'req-u3-1',
    assertCurrent: vi.fn(async () => {}),
  };
}

function installGateway(): void {
  installGatewayServices({
    gatewayMode: 'enforce',
    durableMode: 'record',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    beginInvocation: async () => ({ status: 'started', invocationId: 'inv-u3' }),
    recordEffectIntent: async () => {},
    settleEffect: async () => {},
  });
}

afterEach(() => {
  setExecuteToolFn(undefined);
  __clearGatewayServicesForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave U3 Agent Fixes: P1-A (PreWriteReadinessValve + MCP tool surface + execution scope)', () => {
  it('creative_brief_update accepts genre_tags and scene_graph_update exposes episodeId + line.name guidance', () => {
    const briefTool = registry.get('creative_brief_update')!;
    const briefSchema = briefTool.parameters as z.ZodType<Record<string, unknown>>;
    const parsed = briefSchema.parse({
      autoApply: true,
      updates: {
        genre_tags: ['魔法少女', '热血', '都市奇幻'],
        rawRequirement: '特雷森学园魔法少女东海帝皇',
      },
    });
    expect(parsed.updates).toMatchObject({
      genre_tags: ['魔法少女', '热血', '都市奇幻'],
    });

    const sceneTool = registry.get('scene_graph_update')!;
    expect(sceneTool.description).toContain('scene-graph');
    const actionsSchema = (
      sceneTool.parameters as z.ZodObject<{ actions: z.ZodOptional<z.ZodArray<z.ZodTypeAny>> }>
    ).shape.actions;
    expect(actionsSchema.description).toContain('episodeId');
    expect(actionsSchema.description).toContain('line.name');
  });

  it('normalizeWorkbenchScopeForRequest bundles write-chapter prewrite remediation tools and canonical field targets', () => {
    const scope = normalizeWorkbenchScopeForRequest({
      taskId: 'turn-1',
      goal: '写第2章',
      targets: [
        { domain: 'file' as const, id: 'project.yaml' },
        { domain: 'chapter' as const, id: '第02章' },
      ],
      toolIds: ['write_chapter', 'chapter_write'],
      termination: { kind: 'task' as const, taskId: 'turn-1' },
    });

    for (const toolId of WRITE_CHAPTER_PREWRITE_REMEDIATION_TOOLS) {
      expect(scope.toolIds).toContain(toolId);
    }
    expect(scope.targets).toContainEqual({ domain: 'field', id: 'creative_brief' });
    expect(scope.targets).toContainEqual({ domain: 'field', id: 'scene_graph' });
    expect(scope.targets).toContainEqual({ domain: 'field', id: 'outline' });
    expect(scope.targets).toContainEqual({ domain: 'field', id: 'episode_outlines' });
    expect(scope.targets).toContainEqual({ domain: 'field', id: 'world_setting' });
    expect(scope.targets).toContainEqual({ domain: 'file', id: 'settings/writing-rules.json' });
    expect(scope.targets).toContainEqual({ domain: 'chapter', id: '第02章' });

    // Non-write_chapter field tool request with `file:project.yaml` also gets canonical field target.
    const briefOnly = normalizeWorkbenchScopeForRequest({
      taskId: 'turn-2',
      goal: '更新创作简报',
      targets: [{ domain: 'file' as const, id: 'project.yaml' }],
      toolIds: ['creative_brief_update'],
      termination: { kind: 'task' as const, taskId: 'turn-2' },
    });
    expect(briefOnly.toolIds).toEqual(['creative_brief_update']);
    expect(briefOnly.targets).toContainEqual({ domain: 'field', id: 'creative_brief' });
  });

  it('buildPreWriteValveRemediationPlan never recommends nonexistent write_chapter_brief tool', () => {
    const valve = evaluatePreWriteReadinessValve({
      targetEpisodeId: 'ep-01',
      creativeBrief: { rawRequirement: '前提', genre: '奇幻', tone: '热血' },
      outlineV2: {
        central_conflict: '核心冲突',
        main_goal: '主线目标',
        phases: [{ id: 'p1', title: '卷一', goal: '起步' }],
      },
      episodeOutlines: [
        { id: 'ep-01', index: 0, title: '第1章', core_event: '觉醒', status: 'planned' },
      ],
      sceneGraph: {
        nodes: [
          {
            id: 's1',
            episodeId: 'ep-01',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'normal',
            lineTags: ['l1'],
          },
        ],
        edges: [],
        lines: [
          {
            id: 'l1',
            name: '主线',
            topology_role: 'converging',
            displacement: 'none',
            visibility: { status: 'open' },
          },
        ],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
      assetCards: [
        {
          id: 'c1',
          type: 'character',
          name: '主角',
          tier: 'core',
          tags: ['主角'],
          status: 'draft',
          summary: 's',
          relationships: [],
          sourceRefs: [],
        } as never,
      ],
      writingRulesInitialized: true,
      chapterBrief: {},
    });

    const plan = buildPreWriteValveRemediationPlan(valve);
    const goalStep = plan.autoRemediationSteps.find((s) => s.checkId === 'plot.chapter_brief_goal');
    expect(goalStep).toBeDefined();
    expect(goalStep!.suggestedTools).toContain('write_chapter');
    expect(goalStep!.suggestedTools).not.toContain('write_chapter_brief');
  });

  it('write_chapter gracefully derives chapterBrief.goal, transient scene node, and genre metadata from substantive episode_outlines when not under strict enforceReadinessValve', async () => {
    const projectPath = makeTempProject();
    writeFileSync(
      path.join(projectPath, 'chapters', '第01章.md'),
      '# 第1章 星辉落在旧跑道\n\n正文内容足够完整。',
      'utf8',
    );

    const projectDoc = {
      meta: {
        id: 'teio-book',
        name: '魔法少女东海帝皇',
        version: 1,
        type: 'novel',
        logline: '异界蚀界降临特雷森学园，东海帝皇觉醒为最强魔法少女。',
        synopsis: '白天冲击经典三冠，黑夜以帝皇舞步踏碎蚀界相位。',
        created_at: '2026-11-22T00:00:00Z',
        updated_at: '2026-11-23T00:00:00Z',
      },
      storyboard: { shots: [] },
      creative_brief: {
        rawRequirement: '异界蚀界降临特雷森学园，东海帝皇觉醒为最强魔法少女。',
        tone: '热血奇幻',
        genre_tags: [],
      },
      outline_v2: {
        central_conflict: '白昼竞速与黑夜蚀界双线交织，步频魔力反冲威胁骨骼。',
        main_goal: '守住特雷森学园并跨越低谷完成有马纪念奇迹复活。',
        phases: [{ id: 'vol-1', title: '第一卷 星辉初燃', goal: '击退初现的蚀界并立下秘密约定' }],
      },
      episode_outlines: [
        {
          id: 'ep-1',
          index: 0,
          title: '第1章 星辉落在旧跑道',
          core_event: '帝皇觉醒并初遇蚀界',
          phase_ref: 'vol-1',
          status: 'drafted',
        },
        {
          id: 'ep-2',
          index: 1,
          title: '第2章 帝皇舞步踏碎死域',
          core_event: '帝皇在旧看台以帝皇舞步首次击退虚空怠惰兽并逼退维斯佩拉',
          phase_ref: 'vol-1',
          status: 'planned',
        },
      ],
      scene_graph: {
        nodes: [],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
      asset_cards: [
        {
          id: 'card-teio',
          type: 'character',
          name: '东海帝皇',
          tier: 'core',
          characterTier: 'S',
          basics: { functionalRole: '主角' },
          appearance: { visualSignature: '栗色长发与总是昂起的下巴' },
          personality: { surface: '自信张扬的王牌', innerTruth: '害怕辜负期待与旧伤复发' },
          desireAndBottomline: {
            coreDesire: '重返旧跑道证明无敌帝皇步法',
            coreFear: '再次因伤离场令队友失望',
            oocAnchors: ['绝不会在跑道上主动认输退缩'],
          },
          voice: { speechStyle: '明快元气，尾音上扬', behaviorStyle: '说话时习惯昂头摆出王牌姿态' },
          background: { keyPastEvents: ['曾在决胜弯道遭遇重伤被迫停赛'] },
          soulCraft: {
            readerHook: '阳光王牌藏着绝不低头的倔强',
            humanNoise: '紧张时偷偷对着护腕嘀咕步频',
            arcType: 'positive',
          },
          tags: ['主角'],
          status: 'draft',
          summary: 'Team Spica 王牌',
          relationships: [],
          sourceRefs: [],
        },
      ],
      novel: {
        chapters: [
          {
            id: '第01章',
            title: '第 1 章 星辉落在旧跑道',
            sort_order: 0,
            episode_id: 'ep-1',
            sections: [{ id: 'sec-1', sort_order: 0, content_file: 'chapters/第01章.md' }],
          },
        ],
      },
    };
    writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(projectDoc), 'utf8');
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'chapters', '第01章.md'),
      '第一夜，旧跑道上星辉骤落，东海帝皇觉醒星辰之力击退初现蚀界。',
      'utf8',
    );

    const runChapterChainSpy = vi.fn(async () => ({
      runId: 'run-u3-ep2',
      status: 'completed' as const,
      artifacts: {
        'draft.initial': { title: '第 2 章 帝皇舞步踏碎死域', text: '正文', wordCount: 2800 },
      },
      errors: [],
    }));

    const ctx: ToolContext = {
      sessionId: 'sess-u3-write',
      projectPath,
      abort: new AbortController().signal,
      nativeTurnReference: {
        originalRequestId: 'req-u3-write',
        sessionId: 'sess-u3-write',
      } as never,
      skillExecutor: {
        executeSubskill: vi.fn() as never,
        runChapterChain: runChapterChainSpy as never,
        qualifyChapterLanding: vi.fn(async () => true),
        observeNativeChapterWorldSource: vi.fn(async () => ({ state: 'absent' as const })),
        prepareChapterOperation: vi.fn(async () => undefined),
        resolveNativeReadContext: vi.fn(async () => ({
          status: 'qualified' as const,
          context: makeQualifiedReadContext('ep-2', ['ep-1', 'ep-2'], 1),
        })),
      },
    };

    // Contract guard: empty scene_graph without explicit outlineDepth='skeleton' or skipReadinessValve blocks (no silent auto-ep-scene-*).
    const blockedNoScene = await executeChapterWorkflow({ episodeId: 'ep-2' }, ctx);
    expect((blockedNoScene.metadata as { type?: string } | undefined)?.type).toBe(
      'prewrite-readiness-blocked',
    );
    expect(runChapterChainSpy).toHaveBeenCalledTimes(0);

    // With explicit outlineDepth='skeleton', write_chapter gracefully derives chapterBrief.goal,
    // transient skeleton scene node, and genre metadata from substantive episode_outlines.
    const res = await executeChapterWorkflow({ episodeId: 'ep-2', outlineDepth: 'skeleton' }, ctx);
    expect((res.metadata as { type?: string } | undefined)?.type, res.output).not.toBe(
      'prewrite-readiness-blocked',
    );
    expect(runChapterChainSpy).toHaveBeenCalledTimes(1);

    // Also verify collectAgentPreWriteValveInput directly with allowEpisodeOutlineGracefulDerivation=false still blocks empty genre_tags.
    const strictInput = await collectAgentPreWriteValveInput({
      projectPath,
      targetEpisodeId: 'ep-2',
      rawProjectDoc: projectDoc as unknown as Record<string, unknown>,
      allowEpisodeOutlineGracefulDerivation: false,
      ctx,
    });
    const strictValve = evaluatePreWriteReadinessValve(strictInput);
    expect(strictValve.passed).toBe(false);
    expect(
      strictValve.failedChecks.some((c) => c.checkId === 'foundation.creative_brief_core'),
    ).toBe(true);
  });
});

describe('Wave U3 Agent Fixes: P1-B (controlled tool refusal -> failed-no-effect, not unknown)', () => {
  it('classifies controlled chapter_read read-guard refusal as failed-no-effect instead of unknown', async () => {
    installGateway();
    const readParams = { chapterId: '第01章.md' };
    const native = makeOccurrence('chapter_read', readParams);
    const refusedReadTool: ToolDefinition = {
      id: 'chapter_read',
      description: 'fixture',
      parameters: z.object({}),
      execute: async () =>
        ({
          title: 'chapter_read',
          output:
            '本次阅读范围尚未确定或依据已变化。请通过作者问题选择目标章、视角与时间后再查证。',
          isError: true,
          metadata: {
            ok: false,
            reason: 'chapter-not-eligible:not-eligible:gate-excluded',
            readContextStatus: 'unavailable',
          },
        }) as never,
    };

    const result = await executeGrantedTool({
      tool: refusedReadTool,
      toolId: 'chapter_read',
      params: readParams,
      ctx: {
        projectPath: '/private/u3-proj',
        sessionId: 'sess-u3',
        abort: new AbortController().signal,
        nativeOccurrence: native,
      },
      origin: 'model',
      occurrenceKey: native.occurrenceKey,
    });

    expect(result.metadata?.nativeLeafDisposition).toEqual({
      status: 'failed-no-effect',
      evidence: {
        kind: 'native-tool-no-effect',
        operation: native.operation,
        occurrenceKey: native.occurrenceKey,
        toolId: 'chapter_read',
        paramsHash: native.paramsHash,
        manifestRevision: native.manifestRevision,
      },
    });
  });

  it('keeps unverified chapter_read success (missing descriptor) strictly fail-closed as unknown', async () => {
    installGateway();
    const readParams = { chapterId: '第01章.md' };
    const native = makeOccurrence('chapter_read', readParams);
    const unverifiedReadTool: ToolDefinition = {
      id: 'chapter_read',
      description: 'fixture',
      parameters: z.object({}),
      execute: async () => ({
        title: 'chapter_read',
        output: 'leaked prose without witness',
        metadata: { ok: true },
      }),
    };

    const result = await executeGrantedTool({
      tool: unverifiedReadTool,
      toolId: 'chapter_read',
      params: readParams,
      ctx: {
        projectPath: '/private/u3-proj',
        sessionId: 'sess-u3',
        abort: new AbortController().signal,
        nativeOccurrence: native,
      },
      origin: 'model',
      occurrenceKey: native.occurrenceKey,
    });

    expect(result.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
  });

  it('classifies scene_graph_update pre-write schema validation refusal as failed-no-effect instead of unknown', async () => {
    installGateway();
    const sgParams = {
      autoApply: true,
      actions: [{ op: 'add_line', line: { id: 'line-main' } }],
    };
    const native = makeOccurrence('scene_graph_update', sgParams);
    const refusedSgTool: ToolDefinition = {
      id: 'scene_graph_update',
      description: 'fixture',
      parameters: z.object({}),
      execute: async () =>
        ({
          title: 'scene_graph_update',
          output: '场景结构更新被拒：投影后的结构数据校验失败（line.name 必填）。',
          isError: true,
          metadata: {
            ok: false,
            applied: false,
            reason: 'projection-validation-failed',
            nativeLeafDisposition: { status: 'failed-no-effect' },
          },
        }) as never,
    };

    const result = await executeGrantedTool({
      tool: refusedSgTool,
      toolId: 'scene_graph_update',
      params: sgParams,
      ctx: {
        projectPath: '/private/u3-proj',
        sessionId: 'sess-u3',
        abort: new AbortController().signal,
        nativeOccurrence: native,
      },
      origin: 'model',
      occurrenceKey: native.occurrenceKey,
    });

    expect(result.metadata?.nativeLeafDisposition).toEqual({
      status: 'failed-no-effect',
      evidence: {
        kind: 'native-tool-no-effect',
        operation: native.operation,
        occurrenceKey: native.occurrenceKey,
        toolId: 'scene_graph_update',
        paramsHash: native.paramsHash,
        manifestRevision: native.manifestRevision,
      },
    });
  });

  it('P1-1: never overwrites explicit unknown disposition or profileEffect=unknown, rejects forged evidence, and keeps uncertified ok=false fail-closed', async () => {
    installGateway();
    const params = { autoApply: true, note: 'writer prefers terse pacing' };

    // 1. Explicit nativeLeafDisposition.status === 'unknown' (e.g. authorProfileHandlers uncertain=true)
    const native1 = makeOccurrence('author_profile_update', params);
    const explicitUnknownTool: ToolDefinition = {
      id: 'author_profile_update',
      description: 'fixture',
      parameters: z.object({}),
      execute: async () =>
        ({
          title: 'author_profile_update',
          output: '本次笔记的写入结果尚未确认',
          isError: true,
          metadata: {
            ok: false,
            profileEffect: 'unknown',
            nativeLeafDisposition: { status: 'unknown' },
          },
        }) as never,
    };
    const res1 = await executeGrantedTool({
      tool: explicitUnknownTool,
      toolId: 'author_profile_update',
      params,
      ctx: {
        projectPath: '/private/u3-proj',
        sessionId: 'sess-u3',
        abort: new AbortController().signal,
        nativeOccurrence: native1,
      },
      origin: 'model',
      occurrenceKey: native1.occurrenceKey,
    });
    expect(res1.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });

    // 2. Forged/mismatched evidence on failed-no-effect is REJECTED (stays unknown)
    const native2 = makeOccurrence('scene_graph_update', params);
    const forgedEvidenceTool: ToolDefinition = {
      id: 'scene_graph_update',
      description: 'fixture',
      parameters: z.object({}),
      execute: async () =>
        ({
          title: 'scene_graph_update',
          output: 'refused',
          isError: true,
          metadata: {
            ok: false,
            applied: false,
            type: 'workbench-effect-refused',
            nativeLeafDisposition: {
              status: 'failed-no-effect',
              evidence: { kind: 'native-tool-no-effect', toolId: 'forged-other-tool' },
            },
          },
        }) as never,
    };
    const res2 = await executeGrantedTool({
      tool: forgedEvidenceTool,
      toolId: 'scene_graph_update',
      params,
      ctx: {
        projectPath: '/private/u3-proj',
        sessionId: 'sess-u3',
        abort: new AbortController().signal,
        nativeOccurrence: native2,
      },
      origin: 'model',
      occurrenceKey: native2.occurrenceKey,
    });
    expect(res2.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });

    // 3. Uncertified post-write catch returning ok: false (without certified failed-no-effect) stays unknown
    const native3 = makeOccurrence('scene_graph_update', params);
    const uncertifiedCatchTool: ToolDefinition = {
      id: 'scene_graph_update',
      description: 'fixture',
      parameters: z.object({}),
      execute: async () =>
        ({
          title: 'scene_graph_update',
          output: 'Error: post-write disk flush failed',
          isError: true,
          metadata: { ok: false, error: 'post-write-disk-flush-failed' },
        }) as never,
    };
    const res3 = await executeGrantedTool({
      tool: uncertifiedCatchTool,
      toolId: 'scene_graph_update',
      params,
      ctx: {
        projectPath: '/private/u3-proj',
        sessionId: 'sess-u3',
        abort: new AbortController().signal,
        nativeOccurrence: native3,
      },
      origin: 'model',
      occurrenceKey: native3.occurrenceKey,
    });
    expect(res3.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });

    // 4. Multi-chapter read_chapters(mode="full_text") with one ok:true subResult (no descriptor) + one failure stays unknown
    const readParams = { mode: 'full_text', chapterIds: ['ch-1', 'ch-2'] };
    const native4 = makeOccurrence('read_chapters', readParams);
    const partialLeakReadTool: ToolDefinition = {
      id: 'read_chapters',
      description: 'fixture',
      parameters: z.object({}),
      execute: async () =>
        ({
          title: 'read_chapters',
          output: 'ch-1 leaked prose without witness; ch-2 failed',
          metadata: {
            ok: false,
            mode: 'full_text',
            subResults: [
              { toolId: 'chapter_read', callIndex: 0, ok: true },
              { toolId: 'chapter_read', callIndex: 1, ok: false, error: 'read-guard-refused' },
            ],
          },
        }) as never,
    };
    const res4 = await executeGrantedTool({
      tool: partialLeakReadTool,
      toolId: 'read_chapters',
      params: readParams,
      ctx: {
        projectPath: '/private/u3-proj',
        sessionId: 'sess-u3',
        abort: new AbortController().signal,
        nativeOccurrence: native4,
      },
      origin: 'model',
      occurrenceKey: native4.occurrenceKey,
    });
    expect(res4.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
  });

  it('P2-3: normalizeWorkbenchScopeForRequest enforces workbenchScopeSchema caps (toolIds <= 100, targets <= 200)', () => {
    const manyTools = [
      'write_chapter',
      ...Array.from({ length: 98 }, (_, i) => `custom_tool_${i}`),
    ];
    const manyTargets = Array.from({ length: 198 }, (_, i) => ({
      domain: 'chapter' as const,
      id: `ch-${i}`,
    }));
    const normalized = normalizeWorkbenchScopeForRequest({
      taskId: 'turn-cap',
      goal: 'cap test',
      toolIds: manyTools,
      targets: manyTargets,
      termination: { kind: 'task' as const, taskId: 'turn-cap' },
    });
    expect(normalized.toolIds.length).toBeLessThanOrEqual(100);
    expect(normalized.targets.length).toBeLessThanOrEqual(200);
  });

  it('P1-4: collectAgentPreWriteValveInput fails closed on query_chapter_summary list_failed/throw and skips calling when rawEpisodes is empty', async () => {
    const projectPath = makeTempProject();
    writeFileSync(path.join(projectPath, 'chapters', '第01章.md'), '# 第1章\n\n完整正文。', 'utf8');
    const baseDoc = {
      meta: {
        id: 'p-valve',
        name: 'P',
        version: 1,
        type: 'novel',
        created_at: '2026-11-22T00:00:00Z',
        updated_at: '2026-11-23T00:00:00Z',
      },
      storyboard: { shots: [] },
      creative_brief: { rawRequirement: '前提', genre: '奇幻', tone: '热血' },
      outline_v2: {
        central_conflict: '冲突',
        main_goal: '目标',
        phases: [{ id: 'p1', title: '卷一', goal: '起步' }],
      },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第1章', core_event: '觉醒', status: 'drafted' },
        { id: 'ep-2', index: 1, title: '第2章', core_event: '遭遇战', status: 'planned' },
      ],
      novel: {
        chapters: [
          {
            id: '第01章',
            title: '第1章',
            sort_order: 0,
            episode_id: 'ep-1',
            sections: [{ id: 'sec-1', sort_order: 0, content_file: 'chapters/第01章.md' }],
          },
        ],
      },
    };
    const ctx: ToolContext = {
      sessionId: 'sess-u3-sum',
      projectPath,
      abort: new AbortController().signal,
      readContext: makeQualifiedReadContext('ep-2', ['ep-1', 'ep-2'], 1),
    };

    // 1. list_failed -> fail-closed (hasFreshSummary: false, hasFreshWorldExtraction: false)
    setExecuteToolFn(async (toolId) => {
      if (toolId === 'query_chapter_summary') {
        return {
          title: 'query_chapter_summary',
          output: '章节摘要查询失败: SQLITE_CORRUPT',
          metadata: { ok: false, reason: 'list_failed', error: 'SQLITE_CORRUPT' },
        };
      }
      return { title: toolId, output: '', metadata: { ok: true } };
    });
    const listFailedInput = await collectAgentPreWriteValveInput({
      projectPath,
      targetEpisodeId: 'ep-2',
      rawProjectDoc: baseDoc as unknown as Record<string, unknown>,
      allowEpisodeOutlineGracefulDerivation: false,
      ctx,
    });
    expect(listFailedInput.priorDraftedChapters?.[0]).toMatchObject({
      hasProse: true,
      hasFreshSummary: false,
      hasFreshWorldExtraction: false,
    });

    // 2. query_chapter_summary throws -> fail-closed
    setExecuteToolFn(async (toolId) => {
      if (toolId === 'query_chapter_summary') {
        throw new Error('SQLITE_IOERR: disk I/O error');
      }
      return { title: toolId, output: '', metadata: { ok: true } };
    });
    const thrownInput = await collectAgentPreWriteValveInput({
      projectPath,
      targetEpisodeId: 'ep-2',
      rawProjectDoc: baseDoc as unknown as Record<string, unknown>,
      allowEpisodeOutlineGracefulDerivation: true,
      ctx,
    });
    expect(thrownInput.priorDraftedChapters?.[0]).toMatchObject({
      hasProse: true,
      hasFreshSummary: false,
      hasFreshWorldExtraction: false,
    });

    // 3. rawEpisodes.length === 0 -> does NOT call query_chapter_summary
    const summarySpy = vi.fn(async (toolId: string) => ({
      title: toolId,
      output: '',
      metadata: { ok: true },
    }));
    setExecuteToolFn(summarySpy);
    const noEpisodesDoc = { ...baseDoc, episode_outlines: [] };
    await collectAgentPreWriteValveInput({
      projectPath,
      targetEpisodeId: 'ep-2',
      rawProjectDoc: noEpisodesDoc as unknown as Record<string, unknown>,
      ctx,
    });
    expect(summarySpy.mock.calls.some(([toolId]) => toolId === 'query_chapter_summary')).toBe(
      false,
    );
  });
});
