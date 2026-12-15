import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applySceneGraphActions,
  LEGACY_SCATTERED_READ_TOOL_IDS,
  sanitizeProtocolPlaceholderChunk,
  sceneGraphActionSchema,
  sceneGraphSchema,
  stripProtocolPlaceholderTags,
  type NativeDialoguePorts,
  type NativeReadContext,
  type PiNativeOneShotInput,
} from '@closure/shared-contracts';
import { evaluatePreWriteReadinessValve } from '@closure/shared-contracts/agent-tools';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { executeRemoteTool, setExecuteToolFn } from '../src/tool/remote';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import {
  classifyAuthorScopeGateHold,
  isAuthorScopeGateHold,
} from '../src/runtime/workflow/nativeDialogueBridge';
import { bridgeFaceToolIds } from '../src/agent/bridgeExecutor';
import { filterToolsForPolicy } from '../src/runtime/toolPolicy';
import {
  compileSharedStoryContext,
  deriveChapterOrderMetadata,
} from '../src/context/sharedStoryContext';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { closeDb } from '../src/agent/persistence';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import type { ToolContext } from '../src/types';

function makeToolCtx(projectPath: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'sess-w10a',
    projectPath,
    abort: new AbortController().signal,
    ...overrides,
  };
}

describe('Wave 10A contracts/agent/model-protocols regression suite', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
    setTaskSlotResolver(undefined);
    for (const dir of tempDirs.splice(0)) {
      closeDb(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('BUG-BLOCKER-01: toolInputJsonSchema(scene_graph_update) preserves all scene/line/patch fields and passes 1A valve', () => {
    const tool = registry.get('scene_graph_update')!;
    expect(tool).toBeDefined();
    const jsonSchema = toolInputJsonSchema(tool.parameters) as {
      type: string;
      properties: {
        actions: {
          items: { oneOf?: Record<string, unknown>[]; anyOf?: Record<string, unknown>[] };
        };
      };
    };
    expect(jsonSchema.type).toBe('object');
    const branches =
      jsonSchema.properties.actions.items.oneOf ?? jsonSchema.properties.actions.items.anyOf ?? [];
    const findOp = (op: string) =>
      branches.find((b) => {
        const props = b.properties as Record<string, Record<string, unknown>> | undefined;
        return (
          props?.op?.const === op || (Array.isArray(props?.op?.enum) && props.op.enum.includes(op))
        );
      });

    const addScene = findOp('add_scene');
    const addSceneObj = (addScene?.properties as Record<string, Record<string, unknown>>)?.scene;
    expect(addSceneObj?.additionalProperties).not.toBe(false);
    for (const key of [
      'id',
      'episodeId',
      'title',
      'summary',
      'storyTime',
      'assetRefs',
      'lineId',
      'lineTags',
    ]) {
      expect(addSceneObj?.properties, `add_scene.scene must preserve ${key}`).toHaveProperty(key);
    }

    const updateScene = findOp('update_scene');
    const updatePatchObj = (updateScene?.properties as Record<string, Record<string, unknown>>)
      ?.patch;
    expect(updatePatchObj?.additionalProperties).not.toBe(false);
    expect(updatePatchObj?.properties).toHaveProperty('episodeId');
    expect(updatePatchObj?.properties).toHaveProperty('title');

    const addLine = findOp('add_line');
    const addLineObj = (addLine?.properties as Record<string, Record<string, unknown>>)?.line;
    expect(addLineObj?.required).toEqual(expect.arrayContaining(['id', 'name']));
    expect(addLineObj?.properties).toHaveProperty('name');

    // End-to-end projection + PreWriteReadinessValve
    const epId = 'ep-3';
    const actions = [
      sceneGraphActionSchema.parse({ op: 'add_line', line: { id: 'l-main', name: '主线' } }),
      sceneGraphActionSchema.parse({
        op: 'add_scene',
        scene: {
          id: 'sc-3-1',
          episodeId: epId,
          lineId: 'l-main',
          title: '甜点屋试探',
          summary: '试探左踝旧伤',
          storyTime: 5,
          assetRefs: ['char-1'],
        },
      }),
    ];
    const projected = sceneGraphSchema.parse(
      applySceneGraphActions(sceneGraphSchema.parse({}), actions),
    );
    const valve = evaluatePreWriteReadinessValve({
      targetEpisodeId: epId,
      episodeOutlines: [
        { id: epId, index: 2, title: '第三集', summary: '雨夜破阵', status: 'planned' } as never,
      ],
      sceneGraph: projected,
    });
    expect(valve.checks.find((c) => c.checkId === 'plot.episode_scenes')?.passed).toBe(true);
  });

  it('BUG-P1-02: exempts read-context-unavailable gate holds from circuit-breaker error counting and allows inspect_atlas(capabilities)', async () => {
    expect(
      isAuthorScopeGateHold('当前阅读范围不可用', {
        ok: false,
        readContextStatus: 'unavailable',
        reason: 'read-context-unavailable:discussion',
      }),
    ).toBe(true);
    expect(
      isAuthorScopeGateHold('项目元数据已更新（read-context-unavailable:source-changed）', {
        ok: false,
        reason: 'read-context-unavailable:source-changed',
        actionRequired: 'ask_author_read_context',
      }),
    ).toBe(true);
    expect(
      isAuthorScopeGateHold(
        '本次阅读范围尚未确定或依据已变化。请通过作者问题选择目标章、视角与时间后再查证。',
        { ok: false },
      ),
    ).toBe(true);
    expect(
      isAuthorScopeGateHold('Error: invalid schema parameter', {
        ok: false,
        reason: 'invalid-action-schema',
      }),
    ).toBe(false);

    // inspect_atlas(mode="capabilities") strips unavailable story-time readContext when delegating
    const seenContexts: Array<NativeReadContext | undefined> = [];
    setExecuteToolFn(async (toolId, _params, ctx) => {
      if (toolId === 'atlas_capabilities') {
        seenContexts.push(ctx.readContext);
        return {
          title: 'atlas_capabilities',
          output: '{"collections":["maps"],"tools":[]}',
          metadata: { ok: true },
        };
      }
      throw new Error(`unexpected tool: ${toolId}`);
    });
    const unavailableRc = {
      version: 1,
      h: { kind: 'unavailable', reason: 'discussion' },
      t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
      pov: { kind: 'author' },
    } as unknown as NativeReadContext;
    const atlasTool = registry.get('inspect_atlas')!;
    const res = await atlasTool.execute(
      { mode: 'capabilities' },
      makeToolCtx('/proj', { readContext: unavailableRc }),
    );
    expect(res.metadata?.ok).toBe(true);
    expect(seenContexts).toEqual([undefined]);
  });

  it('BUG-P1-03: W3A retires legacy read tools from registry.all() while policy still gates synthetic legacy tools for primary Leader vs child', () => {
    const legacyChapterRead = registry.get('chapter_read')!;
    expect(legacyChapterRead).toBeDefined();
    const withLegacyPool = [...registry.all(), legacyChapterRead];

    const childVisible = filterToolsForPolicy({
      tools: withLegacyPool,
      sessionMode: 'readonly',
      sessionRole: 'child',
    }).map((t) => t.id);
    expect(childVisible).toContain('chapter_read');
    expect(childVisible).toContain('read_chapters');

    const primaryExec = filterToolsForPolicy({
      tools: withLegacyPool,
      sessionMode: 'execution',
      sessionRole: 'primary',
    }).map((t) => t.id);
    expect(primaryExec).not.toContain('chapter_read');
    expect(primaryExec).not.toContain('catalog_entries');
    expect(primaryExec).toContain('read_chapters');
    expect(primaryExec).toContain('recall_story');
  });

  it('BUG-P1-05: inspect_plot({}) never crashes with undefined output; scene_graph_read(planPreview:{}) returns clean refusal; inspect_world(slice) guides on read-context-t-unknown', async () => {
    setExecuteToolFn(async (toolId) => {
      if (toolId === 'scene_graph_read') {
        return {
          title: 'scene_graph_read',
          output: '{"nodes":[],"edges":[],"lines":[]}',
          metadata: { ok: true },
        };
      }
      if (toolId === 'query_world_slice') {
        return {
          title: 'query_world_slice',
          output: '切面查询失败: read-context-t-unknown',
          metadata: { ok: false, error: 'read-context-t-unknown' },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const inspectPlot = registry.get('inspect_plot')!;
    // Missing mode ({}) defaults cleanly to scene_graph instead of returning undefined
    const defaultRes = await inspectPlot.execute({} as never, makeToolCtx('/proj'));
    expect(defaultRes).toBeDefined();
    expect(typeof defaultRes.output).toBe('string');
    expect(defaultRes.metadata?.ok).toBe(true);

    // Unrecognized mode returns structured validation error instead of undefined
    const badModeRes = await inspectPlot.execute(
      { mode: 'nonexistent_mode' } as never,
      makeToolCtx('/proj'),
    );
    expect(badModeRes).toBeDefined();
    expect(badModeRes.metadata?.ok).toBe(false);
    expect(badModeRes.metadata?.reason).toBe('unsupported-mode');

    // scene_graph_read with empty planPreview: {} returns clean non-crash guidance
    const sgReadRes = await executeRemoteTool(
      'scene_graph_read',
      { planPreview: {} },
      makeToolCtx('/proj'),
    );
    expect(sgReadRes.metadata?.ok).toBe(false);
    expect(sgReadRes.metadata?.reason).toBe('invalid-plan-preview');
    expect(sgReadRes.output).toContain('authorPlans: true');

    // inspect_world(slice) enriches read-context-t-unknown with actionable guidance
    const inspectWorld = registry.get('inspect_world')!;
    const sliceRes = await inspectWorld.execute(
      { mode: 'slice', withPatches: true },
      makeToolCtx('/proj'),
    );
    expect(sliceRes.metadata?.ok).toBe(false);
    expect(sliceRes.output).toContain('read-context-t-unknown');
    expect(sliceRes.output).toContain('writing_rules');
  });

  it('BUG-P2-01: strips <tool_call_placeholder> in shared sanitizer without stripping story tags', () => {
    expect(stripProtocolPlaceholderTags('你好\n\n<tool_call_placeholder>')).toBe('你好');
    expect(stripProtocolPlaceholderTags('正文<系统提示>尖括号保留</系统提示>')).toBe(
      '正文<系统提示>尖括号保留</系统提示>',
    );
  });

  it('BUG-P2-03: read_chapters(list) strips .md and read_chapters(full_text) + chapter_read auto-strip trailing .md', async () => {
    const readCalls: string[] = [];
    setExecuteToolFn(async (toolId, params) => {
      if (toolId === 'chapter_list') {
        return {
          title: 'chapter_list',
          output: '第01章.md: 第 1 章 星辉落在旧跑道\n第02章.md: 第 2 章 帝皇舞步踏碎死域',
          metadata: { count: 2 },
        };
      }
      if (toolId === 'chapter_read') {
        const cid = (params as { chapterId: string }).chapterId;
        readCalls.push(cid);
        return { title: `chapter: ${cid}`, output: `正文(${cid})`, metadata: { ok: true } };
      }
      throw new Error(`unexpected tool: ${toolId}`);
    });

    const readChapters = registry.get('read_chapters')!;
    const listRes = await readChapters.execute({ mode: 'list' }, makeToolCtx('/proj'));
    expect(listRes.output).toContain('第01章: 第 1 章');
    expect(listRes.output).not.toContain('第01章.md');

    const fullRes = await readChapters.execute(
      { mode: 'full_text', chapterId: '第01章.md' },
      makeToolCtx('/proj'),
    );
    expect(fullRes.output).toBe('正文(第01章)');

    const directRes = await executeRemoteTool(
      'chapter_read',
      { chapterId: '第02章.md' },
      makeToolCtx('/proj'),
    );
    expect(directRes.output).toBe('正文(第02章)');
    expect(readCalls).toEqual(['第01章', '第02章']);
  });

  it('BUG-P2-04: runAgentWithExplicitSystem routes strict oneshot reader-audit through runNativeOneShot instead of runNativeChild', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w10a-audit-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      'meta:\n  title: 测试作品\nnovel:\n  chapters: []\n',
      'utf8',
    );

    setTaskSlotResolver(() => ({ keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' }));

    const oneShotCalls: PiNativeOneShotInput[] = [];
    const childSpy = vi.fn(async () => {
      throw new Error('native-child-oneshot-role-required');
    });
    const nativeDialogue: NativeDialoguePorts = {
      isNativeModelSupported: async () => true,
      runNativeTurn: vi.fn(async () => ({ status: 'completed' as const, content: '' })),
      runNativeChild: childSpy as unknown as NativeDialoguePorts['runNativeChild'],
      runNativeOneShot: vi.fn(async (input: PiNativeOneShotInput) => {
        oneShotCalls.push(input);
        return {
          content: '### 总评\n节奏流畅，建议打磨第二段动作描写。\n<tool_call_placeholder>',
          modelRef: input.modelRef ?? { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' },
          nativeEntryId: 'entry-audit-1',
          replayed: false,
        };
      }),
      cancelNativeRun: vi.fn(async () => ({ cancelled: true })),
    };

    const wf = createWorkflowRuntime({ nativeDialogue });
    const parent = wf.createSession({ agentName: 'leader', projectPath: dir, mode: 'discussion' });
    const res = await wf.runAgentWithExplicitSystem(
      parent.id,
      'reader-audit',
      {
        draftText: '测试正文内容',
        chapterId: '第02章',
        chapterTitle: '帝皇舞步踏碎死域',
        episodeId: 'ep-2',
        episodeSummary: '破阵',
        lintReport: '0 高危',
      },
      { allowedTools: [] },
    );

    expect(childSpy).not.toHaveBeenCalled();
    expect(oneShotCalls).toHaveLength(1);
    expect(oneShotCalls[0]?.source).toBe('reader-audit');
    expect(res.content).toContain('节奏流畅');
    expect(res.content).not.toContain('<tool_call_placeholder>');
  });

  it('BUG-P2-05: rewrite_passage cleans duplicate 第 第02章 章 and <live_story_radar> picks episode 3 when 2 chapters are on disk', async () => {
    setExecuteToolFn(async () => ({
      title: 'chapter_write: 第02章',
      output: '第 第02章 章已写入并保存（约 2964 字），可以继续下一章了。',
      metadata: { ok: true },
    }));
    const rw = await executeRemoteTool(
      'rewrite_passage',
      { chapterId: '第02章', originalText: 'a', replacement: 'b' },
      makeToolCtx('/proj'),
    );
    expect(rw.output).toBe('第02章已写入并保存（约 2964 字），可以继续下一章了。');
    expect(rw.output).not.toContain('第 第02章 章');

    // <live_story_radar> next pending episode with 2 chapters written on disk while episode_outlines status is still "planned"
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w10a-radar-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(dir, 'chapters', '第01章.md'),
      '# 第 1 章 星辉落在旧跑道\n正文一',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', '第02章.md'),
      '# 第 2 章 帝皇舞步踏碎死域\n正文二',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  title: 魔法少女东海帝皇',
        'novel:',
        '  chapters:',
        '    - id: 第01章',
        '      title: 第 1 章 星辉落在旧跑道',
        '      sort_order: 0',
        '      sections:',
        '        - content_file: chapters/第01章.md',
        '    - id: 第02章',
        '      title: 第 2 章 帝皇舞步踏碎死域',
        '      sort_order: 1',
        '      sections:',
        '        - content_file: chapters/第02章.md',
        'episode_outlines:',
        '  - id: ep-1',
        '    index: 0',
        '    title: 星辉落在旧跑道',
        '    status: planned',
        '  - id: ep-2',
        '    index: 1',
        '    title: 帝皇舞步踏碎死域',
        '    status: planned',
        '  - id: ep-3',
        '    index: 2',
        '    title: 甜点盘边的静滞黑影',
        '    status: planned',
      ].join('\n'),
      'utf8',
    );

    const compiled = await compileSharedStoryContext({ projectPath: dir });
    expect(compiled.l1LiveStoryRadar.progressAndUnitSummary).toContain('已落盘章节数：2');
    expect(compiled.l1LiveStoryRadar.progressAndUnitSummary).toContain(
      '下一待写集：[ep-3] 甜点盘边的静滞黑影',
    );
    expect(compiled.l1LiveStoryRadar.progressAndUnitSummary).not.toContain('下一待写集：[ep-1]');
  });

  it('P1-1: splits read-context vs execution-grant guidance, rejects false positives on success output, and bounds gate-hold exemption to 2 rounds', async () => {
    // 1. Classifier separation & non-error text immunity
    expect(
      classifyAuthorScopeGateHold(
        '普通正文里提到了 read-context-unavailable 和 请通过 ask_author',
        { ok: true },
      ),
    ).toBeNull();
    expect(
      isAuthorScopeGateHold('普通正文里提到了 read-context-unavailable 和 请通过 ask_author', {
        ok: true,
      }),
    ).toBe(false);
    expect(
      classifyAuthorScopeGateHold('Error: read-context-unavailable', {
        ok: false,
        reason: 'read-context-unavailable',
      }),
    ).toBe('read-context');
    expect(
      classifyAuthorScopeGateHold('需要执行授权', {
        ok: false,
        reason: 'workbench-execution-required',
      }),
    ).toBe('execution-grant');

    // 2. End-to-end nativeDialogueBridge bounded exemption + split guidance
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w10a-p1-1-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      'meta:\n  title: 门控测试\nnovel:\n  chapters: []\n',
      'utf8',
    );
    setTaskSlotResolver(() => ({ keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' }));

    let chapterListCallIdx = 0;
    setExecuteToolFn(async (toolId) => {
      if (toolId !== 'chapter_list') {
        return { title: toolId, output: '', metadata: { ok: true } };
      }
      chapterListCallIdx += 1;
      if (chapterListCallIdx <= 3) {
        return {
          title: 'read_chapters',
          output: 'Error: 本次阅读范围尚未确定',
          metadata: { ok: false, reason: 'read-context-unavailable' },
        };
      }
      if (chapterListCallIdx === 4) {
        return {
          title: 'outline_update',
          output: 'Error: 当前处于讨论态，需要执行授权',
          metadata: { ok: false, reason: 'workbench-execution-required' },
        };
      }
      return {
        title: 'read_chapters',
        output: 'Error: 本次阅读范围尚未确定',
        metadata: { ok: false, reason: 'read-context-unavailable' },
      };
    });

    const toolOutcomes: Array<{ isError: boolean; output: string }> = [];
    const nativeDialogue: NativeDialoguePorts = {
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      runNativeTurn: vi.fn(async (input, executeTool) => {
        // Round 1: 3 parallel calls sharing sourceMessageId='msg-r1' -> all 3 exempted + ask_author guidance
        for (let i = 1; i <= 3; i += 1) {
          const r = await executeTool({
            callId: `c-r1-${i}`,
            toolName: 'read_chapters',
            args: { mode: 'list' },
            sourceMessageId: 'msg-r1',
            callIndex: i - 1,
          });
          toolOutcomes.push({ isError: r.isError, output: r.output });
        }
        // Round 2: execution-grant gate on sourceMessageId='msg-r2' -> exempted + workbench_request_execution guidance
        const r2 = await executeTool({
          callId: 'c-r2-1',
          toolName: 'read_chapters',
          args: { mode: 'list' },
          sourceMessageId: 'msg-r2',
          callIndex: 0,
        });
        toolOutcomes.push({ isError: r2.isError, output: r2.output });
        // Round 3: gate hit again on sourceMessageId='msg-r3' -> exceeds 2-round budget -> isError MUST be true!
        const r3 = await executeTool({
          callId: 'c-r3-1',
          toolName: 'read_chapters',
          args: { mode: 'list' },
          sourceMessageId: 'msg-r3',
          callIndex: 0,
        });
        toolOutcomes.push({ isError: r3.isError, output: r3.output });

        input.onEvent({ kind: 'assistant_start', messageId: 'm-final' });
        input.onEvent({
          kind: 'delta',
          messageId: 'm-final',
          field: 'text',
          text: '收到<tool_call_',
        });
        input.onEvent({
          kind: 'delta',
          messageId: 'm-final',
          field: 'text',
          text: 'placeholder />完毕',
        });
        input.onEvent({
          kind: 'assistant',
          messageId: 'm-final',
          nativeEntryId: 'e-final',
          text: '收到<tool_call_placeholder />完毕',
          toolCalls: [],
        });
        return {
          status: 'completed' as const,
          nativeEntryId: 'e-final',
          modelRef: { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' },
          replayed: false,
        };
      }),
      runNativeChild: vi.fn(async () => ({
        status: 'completed' as const,
        nativeEntryId: 'e-child',
        modelRef: { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' },
        replayed: false,
      })),
      runNativeOneShot: vi.fn(async () => ({
        content: '',
        modelRef: { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' },
        nativeEntryId: 'e-os',
        replayed: false,
      })),
      cancelNativeRun: vi.fn(async () => ({ cancelled: true })),
    };

    const wf = createWorkflowRuntime({ nativeDialogue });
    const sess = wf.createSession({ agentName: 'leader', projectPath: dir, mode: 'discussion' });
    await wf.streamMessage({
      sessionId: sess.id,
      content: '读章节',
      sendEvent: () => {},
    });

    expect(toolOutcomes).toHaveLength(5);
    expect(toolOutcomes[0]!.isError).toBe(false);
    expect(toolOutcomes[1]!.isError).toBe(false);
    expect(toolOutcomes[2]!.isError).toBe(false);
    expect(toolOutcomes[0]!.output).toContain('ask_author');
    expect(toolOutcomes[0]!.output).not.toContain('workbench_request_execution');

    expect(toolOutcomes[3]!.isError).toBe(false);
    expect(toolOutcomes[3]!.output).toContain('workbench_request_execution');
    expect(toolOutcomes[3]!.output).not.toContain('readContextChoices');

    // 3rd distinct gate round restores isError: true so circuit breaker can halt infinite loops
    expect(toolOutcomes[4]!.isError).toBe(true);
  });

  it('P1-4: runDirectOneShot falls back to { keyId: default, modelId: default } when review-judge slot is unconfigured', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w10a-p1-4-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      'meta:\n  title: 单模型测试\nnovel:\n  chapters: []\n',
      'utf8',
    );
    // Explicitly unset slot resolver (simulates single-model user without dedicated review-judge slot)
    setTaskSlotResolver(undefined);

    const oneShotInputs: PiNativeOneShotInput[] = [];
    const nativeDialogue: NativeDialoguePorts = {
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      runNativeTurn: vi.fn(async () => ({
        status: 'completed' as const,
        nativeEntryId: 'e-t',
        modelRef: { keyId: 'default', modelId: 'default' },
        replayed: false,
      })),
      runNativeChild: vi.fn(async () => {
        throw new Error('native-child-oneshot-role-required');
      }),
      runNativeOneShot: vi.fn(async (input: PiNativeOneShotInput) => {
        if (!input.modelRef) {
          throw new Error('pi one-shot: model-unconfigured');
        }
        oneShotInputs.push(input);
        return {
          content: '### 审稿结论\n通过。',
          modelRef: input.modelRef,
          nativeEntryId: 'entry-default-audit',
          replayed: false,
        };
      }),
      cancelNativeRun: vi.fn(async () => ({ cancelled: true })),
    };

    const wf = createWorkflowRuntime({ nativeDialogue });
    const parent = wf.createSession({ agentName: 'leader', projectPath: dir, mode: 'discussion' });
    const res = await wf.runAgentWithExplicitSystem(
      parent.id,
      'reader-audit',
      { draftText: '测试正文' },
      { allowedTools: [] },
    );

    expect(oneShotInputs).toHaveLength(1);
    expect(oneShotInputs[0]?.modelRef).toEqual({ keyId: 'default', modelId: 'default' });
    expect(res.content).toContain('审稿结论');
  });

  it('P2-2: sharedStoryContext skips extra/spinoff and explicitly bound chapters in ordinal fallback and advances disk scan counter', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w10a-p2-2-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(path.join(dir, 'chapters', 'ch01.md'), '# 绑定到第2集的章', 'utf8');
    writeFileSync(path.join(dir, 'chapters', 'sp01.md'), '# 番外篇', 'utf8');
    writeFileSync(
      path.join(dir, 'project.yaml'),
      [
        'meta:',
        '  title: 边界测试作品',
        'novel:',
        '  chapters:',
        '    - id: ch01',
        '      title: 倒叙第二集',
        '      sort_order: 0',
        '      episode_ref: ep-2',
        '      sections:',
        '        - content_file: chapters/ch01.md',
        'episode_outlines:',
        '  - id: ep-1',
        '    index: 0',
        '    title: 第一集正片',
        '    status: planned',
        '  - id: ep-2',
        '    index: 1',
        '    title: 第二集正片',
        '    status: planned',
        '  - id: ep-3',
        '    index: 2',
        '    title: 第三集正片',
        '    status: planned',
      ].join('\n'),
      'utf8',
    );

    const compiled = await compileSharedStoryContext({ projectPath: dir });
    // ep-2 is written via explicit episode_ref, but ep-1 MUST remain pending (not shadowed by ch01's ordinal or sp01.md!)
    expect(compiled.l1LiveStoryRadar.progressAndUnitSummary).toContain(
      '下一待写集：[ep-1] 第一集正片',
    );
    // sp01.md scanned from disk must not collide with ch01's ordinal 1
    const orderMeta = deriveChapterOrderMetadata(dir);
    expect(orderMeta.chapterOrdinalById['ch01']).toBe(1);
    expect(orderMeta.chapterOrdinalById['sp01']).toBeGreaterThan(1);
    expect(orderMeta.writtenEpisodeIds).toContain('ep-2');
    expect(orderMeta.writtenEpisodeIds).not.toContain('ep-1');
  });

  it('P2-4: bridgeFaceToolIds enforces primary Leader surface excluding legacy scattered read tools while allowing explicit skill opt-in', () => {
    const execBridgeIds = bridgeFaceToolIds(registry.all(), { sessionMode: 'execution' });
    for (const legacyId of LEGACY_SCATTERED_READ_TOOL_IDS) {
      expect(execBridgeIds, `bridgeFaceToolIds should hide ${legacyId}`).not.toContain(legacyId);
    }
    for (const facadeId of [
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
    ]) {
      expect(execBridgeIds).toContain(facadeId);
    }
    const skillOptIn = bridgeFaceToolIds(registry.all(), {
      sessionMode: 'execution',
      activeSkill: { allowedTools: ['recall_story'] },
    });
    expect(skillOptIn).toContain('recall_story');
    expect(skillOptIn).not.toContain('query_story');
  });

  it('NIT-1: sanitizeProtocolPlaceholderChunk handles spaces in <tool_call_placeholder /> and aborted partial flushes non-tag <t', async () => {
    const s1 = sanitizeProtocolPlaceholderChunk('', '正文<tool_call_placeholder ');
    expect(s1.emit).toBe('正文');
    expect(s1.nextBuffer).toBe('<tool_call_placeholder ');
    const s2 = sanitizeProtocolPlaceholderChunk(s1.nextBuffer, '/>尾部');
    expect(s2.emit).toBe('尾部');
    expect(s2.nextBuffer).toBe('');

    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w10a-nit1-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      'meta:\n  title: 中断回吐测试\nnovel:\n  chapters: []\n',
      'utf8',
    );
    setTaskSlotResolver(() => ({ keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' }));

    const nativeDialogue: NativeDialoguePorts = {
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      runNativeTurn: vi.fn(async (input) => {
        input.onEvent({ kind: 'assistant_start', messageId: 'm-abort' });
        input.onEvent({ kind: 'delta', messageId: 'm-abort', field: 'text', text: '半截文本 <t' });
        return {
          status: 'aborted' as const,
          modelRef: { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' },
          replayed: false,
        };
      }),
      runNativeChild: vi.fn(async () => ({
        status: 'completed' as const,
        nativeEntryId: 'c',
        modelRef: { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' },
        replayed: false,
      })),
      runNativeOneShot: vi.fn(async () => ({
        content: '',
        modelRef: { keyId: 'key_001', modelId: 'gemini-4-hydrogen-high' },
        nativeEntryId: 'o',
        replayed: false,
      })),
      cancelNativeRun: vi.fn(async () => ({ cancelled: true })),
    };

    const wf = createWorkflowRuntime({ nativeDialogue });
    const sess = wf.createSession({ agentName: 'leader', projectPath: dir, mode: 'discussion' });
    await expect(
      wf.streamMessage({
        sessionId: sess.id,
        content: '测试中断',
        sendEvent: () => {},
      }),
    ).rejects.toThrow(/aborted/i);
    const aborted = sess.messages.find((m) => m.kind === 'aborted_partial');
    expect(aborted?.content).toBe('半截文本 <t');
  });
});
