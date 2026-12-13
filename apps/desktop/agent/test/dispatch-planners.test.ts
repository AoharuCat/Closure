import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillExecutorRef, ToolContext } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// Story 8.6 R7（design D10/D11 + GAP-2）：dispatch_story_planner / dispatch_episode_planner
// tool 测试（mirror dispatch-researcher.test.ts 形态 + diagnose-impacts.test.ts 的 temp
// project.yaml 写盘模式）。测五块（implement.md Step 5 验证门）：
// 1. 派发接线：runAgentWithExplicitSystem(role 逐字, vars, {allowedTools 白名单逐字}) 被正确
//    调用 + 草案内容回传 leader。
// 2. vars 组装：结构化字段 JSON 序列化 + patternGuide（derivePatternGuide 单源）+
//    narrativeEnumGuide（formatNarrativeEnumGuide 单源）+ 与 yaml user 模板 var 名逐字对齐
//    （防模板 var 漂移——renderTemplate 缺 var 静默空串）。
// 3. graceful：project.yaml 不可读 / skillExecutor 缺 / dispatch 抛错 / 空返回 → 友善降级
//    （不假成功，leader 转文字路径）。
// 4. allowedTools 白名单：exact 数组断言 + 与 registry 注册对齐 + 不越 owns 契约
//    （episode-planner 不含 scene_graph_update——GAP-1 挂锚归 leader 直改）。
// 5. story-planner-agent.yaml GAP-2 微调句存在（requirement 已含作者确认结论时按结论直接产出）
//    + 两 yaml 契约非降级。
// ─────────────────────────────────────────────────────────────────────────────

import {
  EPISODE_PLANNER_ALLOWED_TOOLS,
  EPISODE_PLANNER_ROLE,
  STORY_PLANNER_ALLOWED_TOOLS,
  STORY_PLANNER_ROLE,
  buildEpisodePlannerVars,
  buildStoryPlannerVars,
  dispatchEpisodePlannerTool,
  dispatchStoryPlannerTool,
} from '../src/tool/dispatch-planners';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { formatCompactPromptKv } from '../src/utils/compactPromptKv';
import { closeDb } from '../src/agent/persistence';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import type { DanglingSceneRef } from '@closure/shared-contracts';

registerBuiltinTools();

/** 从 yaml user 模板提取全部 {{var}} 名（与 buildXxxPlannerVars 键集对齐断言用）。 */
function templateVarsOf(template: string): string[] {
  return [...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!);
}

type PlannerDispatchMock = ReturnType<
  typeof vi.fn<NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>>
>;

function plannerExecutor(runAgentWithExplicitSystem: PlannerDispatchMock): SkillExecutorRef {
  return {
    runAgentWithExplicitSystem,
    executeSkillByName: vi.fn<SkillExecutorRef['executeSkillByName']>(),
    runSubagent: vi.fn<SkillExecutorRef['runSubagent']>(),
    runChapterChain: vi.fn<SkillExecutorRef['runChapterChain']>(),
  };
}

/** 齐料项目文档（各站全有 + creative_brief 带合法 structure_pattern——patternGuide 非空路径）。
 *  CR-001（8.6 BMad CR）：大纲键按 projectDocumentSchema 真键 `outline_v2`（旧 fixture 用 `outline`
 *  是错键——dispatch 旧代码读它恒 undefined，集纲规划员收空大纲）。 */
const FULL_PROJECT_DOC = {
  meta: { name: 'test-novel' },
  creative_brief: { rawRequirement: '一个末世修真的复仇故事', structure_pattern: 'anchor-single' },
  world_setting: { premise: '灵气复苏后的废土' },
  asset_cards: [{ id: 'c1', type: 'character', name: '阿米娅' }],
  relationship_graph: { nodes: [{ id: 'c1' }], edges: [] },
  outline_v2: { phases: [{ id: 'p1', title: '卷一' }] },
  scene_graph: { nodes: [], lines: [], edges: [] },
  growth_curve: [],
  pacing_curve: [],
  emotion_curve: { points: [] },
};

describe('dispatch_story_planner / dispatch_episode_planner 派发接线', () => {
  let runAgentWithExplicitSystem: PlannerDispatchMock;
  let ctx: ToolContext;
  let projectPath: string;

  beforeEach(() => {
    runAgentWithExplicitSystem =
      vi.fn<NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>>();
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'dispatch-planners-'));
    ctx = {
      sessionId: 'leader-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: plannerExecutor(runAgentWithExplicitSystem),
    };
  });

  afterEach(() => {
    rmBestEffort(projectPath);
    vi.clearAllMocks();
  });

  it('story-planner：role 逐字 + vars 组装（requirement= intent / 结构化 JSON / patternGuide / narrativeEnumGuide）+ 白名单逐字，草案回传', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    runAgentWithExplicitSystem.mockResolvedValue({ content: '# 大纲草案\n核心冲突：……' });

    const result = await dispatchStoryPlannerTool.execute(
      { intent: '复仇主线，三卷，只产第一卷，核心人物阿米娅' },
      ctx,
    );

    expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
    const [sessionId, role, vars, options] = runAgentWithExplicitSystem.mock.calls[0]!;
    expect(sessionId).toBe('leader-1');
    expect(role).toBe(STORY_PLANNER_ROLE);
    expect(role).toBe('story-planner-agent');

    expect(vars.requirement).toBe('复仇主线，三卷，只产第一卷，核心人物阿米娅');
    expect(vars.world_setting).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.world_setting));
    expect(vars.asset_cards).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.asset_cards));
    expect(vars.relationship_graph).toBe(
      formatCompactPromptKv(FULL_PROJECT_DOC.relationship_graph),
    );
    // patternGuide 复用 derivePatternGuide 单源（anchor-single seed 的中文名可见）
    expect(vars.patternGuide).toContain('锚点单线');
    // narrativeEnumGuide 复用 formatNarrativeEnumGuide 单源（静态词表恒在）
    expect(vars.narrativeEnumGuide).toContain('叙事枚举词表');
    expect(vars.narrativeEnumGuide).toContain('pacingRole');
    // dogfood R2：craftGuide 复用 STORY_PLANNER_CRAFT_GUIDE 单源（engine/craftGuide.ts——四因说
    // 大纲语法四件检查，恒在零 projectDocument 依赖，mirror narrativeEnumGuide 先例）
    expect(vars.craftGuide).toContain('六步法情节弧');
    expect(vars.craftGuide).toContain('期待感钩子');
    expect(vars.craftGuide).toContain('剧情线咬接');
    expect(vars.craftGuide).toContain('高潮前置规划');

    expect(vars.outline_v2).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.outline_v2));
    expect(options!.allowedTools).toEqual([...STORY_PLANNER_ALLOWED_TOOLS]);

    expect(result.output).toContain('核心冲突：……');
    expect(result.metadata).toMatchObject({ ok: true });
  });

  it('child 事件通道透传（dogfood R2 #3 二段）：ctx 带 emitChildEvent 时进派发 options，缺失时不占位', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    runAgentWithExplicitSystem.mockResolvedValue({ content: '草案' });
    const emit = vi.fn();

    await dispatchStoryPlannerTool.execute({ intent: 'x' }, { ...ctx, emitChildEvent: emit });
    expect(runAgentWithExplicitSystem.mock.calls[0]![3]!.emitChildEvent).toBe(emit);

    await dispatchEpisodePlannerTool.execute({ intent: 'x' }, ctx);
    expect('emitChildEvent' in runAgentWithExplicitSystem.mock.calls[1]![3]!).toBe(false);
  });

  it('episode-planner：role 逐字 + 8 vars 全量组装 + 白名单逐字，草案回传', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    runAgentWithExplicitSystem.mockResolvedValue({ content: '# 集纲草案\n第一集：……' });

    const result = await dispatchEpisodePlannerTool.execute(
      { intent: '每卷约 20 集，侧重主线推进' },
      ctx,
    );

    expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
    const [sessionId, role, vars, options] = runAgentWithExplicitSystem.mock.calls[0]!;
    expect(sessionId).toBe('leader-1');
    expect(role).toBe(EPISODE_PLANNER_ROLE);
    expect(role).toBe('episode-planner-agent');

    expect(vars.requirement).toBe('每卷约 20 集，侧重主线推进');
    // CR-001：var 名 `outline` 的源键是 schema 真键 `outline_v2`（var 名 ≠ project.yaml 键名）。
    expect(vars.outline).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.outline_v2));
    expect(vars.scene_graph).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.scene_graph));
    expect(vars.growth_curve).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.growth_curve));
    expect(vars.pacing_curve).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.pacing_curve));
    expect(vars.emotion_curve).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.emotion_curve));
    expect(vars.asset_cards).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.asset_cards));
    expect(vars.relationship_graph).toBe(
      formatCompactPromptKv(FULL_PROJECT_DOC.relationship_graph),
    );

    // Story 8.7 S9 + P1-3：含 episode_outlines_update + query_mentions + 只读世界/地图/伏笔/曲线工具
    expect(vars.world_setting).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.world_setting));
    expect(options!.allowedTools).toEqual([...EPISODE_PLANNER_ALLOWED_TOOLS]);

    expect(result.output).toContain('第一集：……');
    expect(result.metadata).toMatchObject({ ok: true });
  });

  it('BOM 前缀 project.yaml 照常解析（BOM-strip 防御，mirror loadChainProjectInput）', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      `\uFEFF${JSON.stringify(FULL_PROJECT_DOC)}`,
      'utf8',
    );
    runAgentWithExplicitSystem.mockResolvedValue({ content: '草案' });

    const result = await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);
    expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
    const [, , vars] = runAgentWithExplicitSystem.mock.calls[0]!;
    expect(vars.world_setting).toBe(formatCompactPromptKv(FULL_PROJECT_DOC.world_setting));
    expect(result.metadata).toMatchObject({ ok: true });
  });

  it('风格卡（B 路 D7）：settings/style.md 存在 → 两 planner 派发 vars 含精简四节；无卡 → 空串不占位', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'settings', 'style.md'),
      [
        '---',
        'id: style',
        '---',
        '# 风格卡片',
        '',
        '## ① 声音画像',
        '冷静旁观。',
        '',
        '## ⑧ 情绪手法',
        '外化身体反应。',
        '',
        '## ⑪ 期待管理',
        '章尾悬崖切。',
        '',
        '## ⑫ 禁则',
        '不用感叹号。',
        '',
        '## ⑬ 节选（few-shot）',
        '',
        '```text',
        '节选原文不进精简版。',
        '```',
        '',
      ].join('\n'),
      'utf8',
    );
    runAgentWithExplicitSystem.mockResolvedValue({ content: '草案' });

    await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);
    const storyVars = runAgentWithExplicitSystem.mock.calls[0]![2] as Record<string, string>;
    // 四节配方命中（D7：声音画像+禁则+情绪手法+期待管理）；few-shot 原文不进。
    expect(storyVars.styleBrief).toContain('## ① 声音画像');
    expect(storyVars.styleBrief).toContain('## ⑫ 禁则');
    expect(storyVars.styleBrief).toContain('## ⑧ 情绪手法');
    expect(storyVars.styleBrief).toContain('## ⑪ 期待管理');
    expect(storyVars.styleBrief).not.toContain('节选原文不进精简版');

    await dispatchEpisodePlannerTool.execute({ intent: 'I' }, ctx);
    const episodeVars = runAgentWithExplicitSystem.mock.calls[1]![2] as Record<string, string>;
    expect(episodeVars.styleBrief).toContain('## ① 声音画像');

    // 无卡项目：空串（不占位）——删除卡后重派。
    rmSync(path.join(projectPath, 'settings', 'style.md'));
    await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);
    expect(
      (runAgentWithExplicitSystem.mock.calls[2]![2] as Record<string, string>).styleBrief,
    ).toBe('');
  });

  // ── W2 战线 C（task 09-23-e9-followup-fixes）：danglingRefs 供数（读通道 × 派发 execute 路径）──

  it('dispatch_story_planner 派发供数：读通道返回悬空数据 → vars.danglingRefs 含占位清单；episode-planner 不发读通道', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    runAgentWithExplicitSystem.mockResolvedValue({ content: '草案' });
    const readIds: string[] = [];
    setExecuteToolFn(async (toolId: string) => {
      readIds.push(toolId);
      if (toolId === 'info_release_map_read') {
        return {
          title: toolId,
          output: JSON.stringify({ entries: [{ id: 'ir-1', sceneRef: 'courtyard-confession' }] }),
        };
      }
      if (toolId === 'query_promise') {
        return { title: toolId, output: JSON.stringify({ promises: [], beats: [] }) };
      }
      return {
        title: toolId,
        output: JSON.stringify({
          nodes: [
            { id: 's1', lineTags: [], storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
          ],
          edges: [],
          lines: [],
        }),
      };
    });

    try {
      await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);
      const storyVars = runAgentWithExplicitSystem.mock.calls[0]![2] as Record<string, string>;
      expect(storyVars.danglingRefs).toContain('ir-1');
      expect(storyVars.danglingRefs).toContain('courtyard-confession');

      await dispatchEpisodePlannerTool.execute({ intent: 'I' }, ctx);
      // episode-planner 不读悬空清单（withDanglingRefs 不开——三读通道只属 story-planner 派发）。
      expect(readIds).toHaveLength(3);
      expect([...readIds].sort()).toEqual([
        'info_release_map_read',
        'query_promise',
        'scene_graph_read',
      ]);
    } finally {
      setExecuteToolFn(undefined);
    }
  });

  it('dispatch_story_planner 读通道不可用（seam 未注入）→ graceful 空清单，派发主路径零阻断', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    runAgentWithExplicitSystem.mockResolvedValue({ content: '草案' });
    // setExecuteToolFn 未注入（executeRemoteTool 会抛 'executeTool not initialized'——best-effort 捕获降级）。

    const result = await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);

    const [, , vars] = runAgentWithExplicitSystem.mock.calls[0]!;
    expect((vars as Record<string, string>).danglingRefs).toBe('无待对齐引用');
    expect(result.metadata).toMatchObject({ ok: true });
  });
});

describe('existing episode-planner context', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'episode-planner-context-'));
  });

  afterEach(() => {
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  const existingEpisodes = [
    {
      id: 'ep-author-decided',
      index: 4,
      phase_ref: 'p1',
      title: '留下证据',
      status: 'locked',
      summary: '阿米娅把原始账本交给检察官，拒绝销毁账本。',
      core_event: '公开账本，而非烧毁账本。',
      character_progressions: [{ characterId: 'c1', from: '只求复仇', to: '保全证据' }],
      foreshadowing: ['账本末页缺失'],
      payoffs: ['交出钥匙'],
      hook: '证人现身',
    },
    {
      id: 'ep-other-volume',
      index: 19,
      phase_ref: 'p2',
      title: '归还钥匙',
      status: 'planned',
      core_event: '把钥匙归还原主，既定事件不改。',
    },
  ];

  it('dispatches exact current identities, authored events and locked states to the constructed native child prompt', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        ...FULL_PROJECT_DOC,
        episode_outlines: existingEpisodes,
      }),
      'utf8',
    );
    const ports = scriptedNativePorts(
      vi.fn(async () => ({ content: '细化草案', finishReason: 'stop' })),
    );
    vi.mocked(ports.readNativeWorkbenchPolicy!).mockResolvedValue('execution');
    ports.readNativeWorkbench = vi.fn(async ({ sessionId }) => ({
      version: 1 as const,
      revision: 1,
      workId: 'work-test',
      sessionId,
      state: 'execution' as const,
      grant: {
        questionId: 'q-exec',
        questionEntryId: 'pi@1',
        answerEntryId: 'pi@2',
        answerText: '同意进入执行态细化集纲',
        scope: {
          taskId: 'task-ep-plan',
          goal: '细化集纲',
          targets: [{ domain: 'field' as const, id: 'episode_outlines' }],
          toolIds: [...EPISODE_PLANNER_ALLOWED_TOOLS],
          termination: { kind: 'task' as const, taskId: 'task-ep-plan' },
        },
        grantedAtMs: 1,
      },
    }));
    const runtime = createWorkflowRuntime({ nativeDialogue: ports });
    const parent = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });
    await runtime.refreshWorkbenchAuthority(parent.id);
    const intent = '请派分集规划员细化「卷一」这一卷的集纲，保持既有各集已敲定的事件不变。';

    const result = await dispatchEpisodePlannerTool.execute(
      { intent },
      {
        sessionId: parent.id,
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: runtime,
      },
    );

    expect(result.metadata).toMatchObject({ ok: true });
    expect(ports.runNativeChild).toHaveBeenCalledTimes(1);
    const [child] = vi.mocked(ports.runNativeChild).mock.calls[0]!;
    expect(child.taskPrompt).toContain(
      `既有集纲（完整当前快照；[] 表示尚无集纲）：${formatCompactPromptKv(existingEpisodes)}`,
    );
    expect(child.taskPrompt).toContain(intent);
    expect(child.systemPrompt).toContain('已有集的 id、index 和 phase_ref');
    expect(child.systemPrompt).toContain('已敲定事件');
    expect(child.systemPrompt).toContain('status=locked');
    expect(child.tools.map((tool) => tool.id).sort()).toEqual(
      [...EPISODE_PLANNER_ALLOWED_TOOLS].sort(),
    );
    expect(child.maxRounds).toBeUndefined();
  });

  it('read-only/discussion 工作台政策下，只读规划辅助工具保留可见而写工具仍受 resolveVisibleTools 门控', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        ...FULL_PROJECT_DOC,
        episode_outlines: existingEpisodes,
      }),
      'utf8',
    );
    const ports = scriptedNativePorts(
      vi.fn(async () => ({ content: '只读分析草案', finishReason: 'stop' })),
    );
    const runtime = createWorkflowRuntime({ nativeDialogue: ports });
    const parent = runtime.createSession({ agentName: 'writer', projectPath, mode: 'readonly' });

    await dispatchEpisodePlannerTool.execute(
      { intent: '只读核查卷一集纲' },
      {
        sessionId: parent.id,
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: runtime,
      },
    );

    expect(ports.runNativeChild).toHaveBeenCalledTimes(1);
    const [child] = vi.mocked(ports.runNativeChild).mock.calls[0]!;
    const toolIds = child.tools.map((tool) => tool.id);
    expect(toolIds).toContain('recall_story');
    expect(toolIds).toContain('inspect_world');
    expect(toolIds).toContain('inspect_atlas');
    expect(toolIds).toContain('query_world_tables');
    expect(toolIds).toContain('card_schema_read');
    expect(toolIds).toContain('parse_document');
    expect(toolIds).toContain('analyze_image');
    expect(toolIds).not.toContain('episode_outlines_update');
  });

  it.each([{}, { episode_outlines: [] }])(
    'fresh snapshot %j reaches the native child as []',
    async (episodeState) => {
      writeFileSync(
        path.join(projectPath, 'project.yaml'),
        JSON.stringify({
          ...FULL_PROJECT_DOC,
          ...episodeState,
        }),
        'utf8',
      );
      const ports = scriptedNativePorts(
        vi.fn(async () => ({ content: '新集纲草案', finishReason: 'stop' })),
      );
      const runtime = createWorkflowRuntime({ nativeDialogue: ports });
      const parent = runtime.createSession({ agentName: 'writer', projectPath });

      const result = await dispatchEpisodePlannerTool.execute(
        { intent: '切分第一卷' },
        {
          sessionId: parent.id,
          projectPath,
          abort: new AbortController().signal,
          skillExecutor: runtime,
        },
      );

      expect(result.metadata).toMatchObject({ ok: true });
      expect(ports.runNativeChild).toHaveBeenCalledTimes(1);
      const [child] = vi.mocked(ports.runNativeChild).mock.calls[0]!;
      expect(child.taskPrompt).toContain('既有集纲（完整当前快照；[] 表示尚无集纲）：[]');
      expect(child.taskPrompt).not.toContain('{{episode_outlines}}');
    },
  );

  it('supplies the complete existing episode snapshot at the Wave 6B 120000-character cap', () => {
    const episode = { ...existingEpisodes[0], core_event: '事' };
    const baseLen = formatCompactPromptKv([episode]).length;
    episode.core_event = '事'.repeat(1 + (120000 - baseLen));
    const snapshot = formatCompactPromptKv([episode]);
    expect(snapshot.length).toBe(120000);
    expect(
      buildEpisodePlannerVars('保持既有事件', { episode_outlines: [episode] }).episode_outlines,
    ).toBe(snapshot);
  });

  it('P1-3：超限既有集纲（>120000 字符）改为最新集智能滑窗 + 摘要，绝不抛错崩溃', async () => {
    const oversizedEpisodes = Array.from({ length: 12 }, (_, i) => ({
      id: `ep-${i + 1}`,
      index: i,
      phase_ref: 'p1',
      title: `第${i + 1}集`,
      status: i < 3 ? 'locked' : 'planned',
      core_event: `第${i + 1}集事件：` + '事'.repeat(12000),
    }));
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        ...FULL_PROJECT_DOC,
        episode_outlines: oversizedEpisodes,
      }),
      'utf8',
    );
    const runAgentWithExplicitSystem = vi.fn<
      NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>
    >(async () => ({ content: '滑窗续规划草案' }));
    const result = await dispatchEpisodePlannerTool.execute(
      { intent: '延续第12集往后细化' },
      {
        sessionId: 'leader-1',
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: plannerExecutor(runAgentWithExplicitSystem),
      },
    );

    expect(result.metadata).toMatchObject({ ok: true });
    expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
    const [, , vars] = runAgentWithExplicitSystem.mock.calls[0]!;
    expect(vars.episode_outlines.length).toBeLessThanOrEqual(120000);
    expect(vars.episode_outlines).toContain('mode: smart-sliding-window');
    expect(vars.episode_outlines).toContain('totalEpisodes: 12');
    const omittedMatch = vars.episode_outlines.match(/^omittedCount:\s*(\d+)$/m);
    expect(omittedMatch).not.toBeNull();
    expect(Number(omittedMatch![1])).toBeGreaterThan(0);
    const priorIdx = vars.episode_outlines.indexOf('priorDigest:');
    const recentIdx = vars.episode_outlines.indexOf('recentEpisodes:');
    expect(priorIdx).toBeGreaterThan(-1);
    expect(recentIdx).toBeGreaterThan(priorIdx);
    expect(vars.episode_outlines.slice(priorIdx, recentIdx)).toMatch(/id:\s*ep-1\b/);
    expect(vars.episode_outlines.slice(recentIdx)).toMatch(/id:\s*ep-12\b/);
  });

  it.each([null, { id: 'damaged-episode-list' }])(
    'refuses a present invalid snapshot %j instead of treating it as fresh',
    async (episodeState) => {
      writeFileSync(
        path.join(projectPath, 'project.yaml'),
        JSON.stringify({
          ...FULL_PROJECT_DOC,
          episode_outlines: episodeState,
        }),
        'utf8',
      );
      const runAgentWithExplicitSystem =
        vi.fn<NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>>();

      const result = await dispatchEpisodePlannerTool.execute(
        { intent: '保持既有事件' },
        {
          sessionId: 'leader-1',
          projectPath,
          abort: new AbortController().signal,
          skillExecutor: plannerExecutor(runAgentWithExplicitSystem),
        },
      );

      expect(result.metadata).toMatchObject({ ok: false, reason: 'dispatch-failed' });
      expect(result.output).toContain('既有集纲不是有效数组');
      expect(runAgentWithExplicitSystem).not.toHaveBeenCalled();
    },
  );
});

describe('vars 组装（纯函数 + yaml user 模板 var 对齐守卫）', () => {
  it('story-planner vars 键集与 yaml user 模板逐字对齐（防模板 var 漂移→renderTemplate 静默空串）', async () => {
    const { userTemplate } = await loadAgentPrompt(STORY_PLANNER_ROLE);
    expect(userTemplate.length).toBeGreaterThan(50);
    expect(new Set(templateVarsOf(userTemplate))).toEqual(
      new Set(Object.keys(buildStoryPlannerVars('x', {}))),
    );
  });

  it('episode-planner vars 键集与 yaml user 模板逐字对齐', async () => {
    const { userTemplate } = await loadAgentPrompt(EPISODE_PLANNER_ROLE);
    expect(userTemplate.length).toBeGreaterThan(50);
    expect(new Set(templateVarsOf(userTemplate))).toEqual(
      new Set(Object.keys(buildEpisodePlannerVars('x', {}))),
    );
  });

  it('冷启动空项目：缺失字段降级空串，narrativeEnumGuide 恒在，requirement 照传', () => {
    const storyVars = buildStoryPlannerVars('只有一个灵感', {});
    expect(storyVars.requirement).toBe('只有一个灵感');
    expect(storyVars.world_setting).toBe('');
    expect(storyVars.asset_cards).toBe('');
    expect(storyVars.relationship_graph).toBe('');
    // 未选 pattern（structure_pattern 缺省）→ patternGuide 空串 = yaml 四节「按三型推荐」路径
    expect(storyVars.patternGuide).toBe('');
    expect(storyVars.narrativeEnumGuide.length).toBeGreaterThan(0);
    // dogfood R2：craftGuide 恒在（静态常量，冷启动零依赖——同 narrativeEnumGuide）
    expect(storyVars.craftGuide.length).toBeGreaterThan(0);

    const episodeVars = buildEpisodePlannerVars('I', {});
    expect(episodeVars.requirement).toBe('I');
    expect(episodeVars.outline).toBe('');
    expect(episodeVars.scene_graph).toBe('');
    expect(episodeVars.growth_curve).toBe('');
    expect(episodeVars.pacing_curve).toBe('');
    expect(episodeVars.emotion_curve).toBe('');
    expect(episodeVars.asset_cards).toBe('');
    expect(episodeVars.relationship_graph).toBe('');
  });

  it('patternGuide 复用 derivePatternGuide 单源：非法 structure_pattern 视同未选（空指引不抛错）', () => {
    const vars = buildStoryPlannerVars('I', {
      creative_brief: { structure_pattern: 'not-a-real-pattern' },
    });
    expect(vars.patternGuide).toBe('');
  });

  // ── 风格卡片 MVP（B 路 D7）：styleBrief var（buildStyleBrief 单源精简版四节）──

  it('styleBrief：显式传入照供；缺省空串（无卡不占位，恒供 key 防 missing-var warn）', () => {
    const storyVars = buildStoryPlannerVars('I', {}, '风格卡要点内容');
    expect(storyVars.styleBrief).toBe('风格卡要点内容');
    expect(buildStoryPlannerVars('I', {}).styleBrief).toBe('');
    expect(buildEpisodePlannerVars('I', {}).styleBrief).toBe('');
    expect(buildEpisodePlannerVars('I', {}, '四节配方').styleBrief).toBe('四节配方');
  });

  it('dogfood R2：craftGuide 篇幅守预算（≤1200 字，宁精不多——任务约束）+ 四件检查块齐备', async () => {
    const { STORY_PLANNER_CRAFT_GUIDE } = await import('../src/engine/craftGuide');
    expect(STORY_PLANNER_CRAFT_GUIDE.length).toBeLessThanOrEqual(1200);
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('六步法情节弧');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('期待感钩子');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('剧情线咬接');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('高潮前置规划');
    // 先验非硬规则声明在（作者确认结论优先——防检查单变成 LLM 越权改作者决定的依据）。
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('以作者为准');
  });

  // ── W2 战线 C（task 09-23-e9-followup-fixes）：danglingRefs var（第 9 var）──

  const DANGLING: DanglingSceneRef[] = [
    {
      field: 'info_release_map',
      refId: 'courtyard-confession',
      ownerHint: 'ir-1',
      note: '提前透露身世',
    },
    { field: 'promise_ledger', refId: 'gate-duel', ownerHint: 'p1::gate-duel' },
  ];

  it('danglingRefs 有悬空：var = 人话清单（field 人话名 + 条目锚 + 占位 id + 语义短摘）', () => {
    const vars = buildStoryPlannerVars('I', {}, '', DANGLING);
    expect(vars.danglingRefs).toContain('信息释放计划');
    expect(vars.danglingRefs).toContain('读者债');
    expect(vars.danglingRefs).toContain('ir-1');
    expect(vars.danglingRefs).toContain('courtyard-confession');
    expect(vars.danglingRefs).toContain('提前透露身世');
    expect(vars.danglingRefs).toContain('p1::gate-duel');
    expect(vars.danglingRefs).toContain('gate-duel');
  });

  it('danglingRefs 无悬空（缺省 [] / 显式空数组同态）：var =「无待对齐引用」（恒供 key 防 missing-var warn）', () => {
    expect(buildStoryPlannerVars('I', {}).danglingRefs).toBe('无待对齐引用');
    expect(buildStoryPlannerVars('I', {}, '', []).danglingRefs).toBe('无待对齐引用');
    // episode-planner 无此 var（episode 侧 linked_episode_ids 责任分界不做机制）。
    expect('danglingRefs' in buildEpisodePlannerVars('I', {})).toBe(false);
  });

  it('yaml 模板补位：user 模板含 {{danglingRefs}}（键集对齐守卫同文件已有——此处锁 var 消费位次）+ system 含对账纪律锚', async () => {
    const { system, userTemplate } = await loadAgentPrompt(STORY_PLANNER_ROLE);
    expect(userTemplate).toContain('{{danglingRefs}}');
    // 对账纪律段（场结构节内）：承接语义 + 两工具改写机制 + 改写归主线（白名单不扩）。
    expect(system).toContain('悬空引用对账');
    expect(system).toContain('update_entry');
    expect(system).toContain('remove_beat + add_beat');
    expect(system).toContain('不要试图直接调用');
  });

  it('story-planner yaml frontmatter reads info_release_map/promise_registry + 对账要求', async () => {
    const raw = await import('node:fs/promises').then((fs) =>
      fs.readFile(new URL('../prompts/story-planner-agent.yaml', import.meta.url), 'utf8'),
    );
    expect(raw).toContain('- info_release_map');
    expect(raw).toContain('- promise_registry');
    expect(raw).toContain('待对齐引用清单有条目时逐条对账');
  });
});

describe('graceful（mirror dispatch-researcher 五态降级）', () => {
  let runAgentWithExplicitSystem: PlannerDispatchMock;
  let ctx: ToolContext;
  let projectPath: string;

  beforeEach(() => {
    runAgentWithExplicitSystem =
      vi.fn<NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>>();
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'dispatch-planners-graceful-'));
    ctx = {
      sessionId: 'leader-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: plannerExecutor(runAgentWithExplicitSystem),
    };
  });

  afterEach(() => {
    rmBestEffort(projectPath);
    vi.clearAllMocks();
  });

  it('project.yaml 不可读 → 工具报错 graceful（零派发，leader 转文字路径）', async () => {
    // 不写 project.yaml → readFile 抛
    const result = await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);
    expect(result.output).toContain('project.yaml');
    expect(result.output).toContain('outline_update');
    expect(result.metadata).toMatchObject({ ok: false, reason: 'project-unreadable' });
    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled();

    const result2 = await dispatchEpisodePlannerTool.execute({ intent: 'I' }, ctx);
    expect(result2.metadata).toMatchObject({ ok: false, reason: 'project-unreadable' });
    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled();
  });

  it('malformed yaml → 同 project-unreadable graceful', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), 'world_setting: [unclosed', 'utf8');
    const result = await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);
    expect(result.metadata).toMatchObject({ ok: false, reason: 'project-unreadable' });
    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled();
  });

  it('skillExecutor 缺 → 友善降级（不派发）', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    const result = await dispatchStoryPlannerTool.execute(
      { intent: 'I' },
      { ...ctx, skillExecutor: undefined },
    );
    expect(result.output).toContain('不可用');
    expect(result.metadata).toMatchObject({ ok: false, reason: 'dispatch-unavailable' });
    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled();
  });

  it('dispatch 抛错 → 友善降级（不假成功）', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    runAgentWithExplicitSystem.mockRejectedValue(new Error('network down'));
    const result = await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);
    expect(result.output).toContain('派发失败');
    expect(result.output).toContain('network down');
    expect(result.metadata).toMatchObject({ ok: false, reason: 'dispatch-failed' });
  });

  it('空返回 → 友善降级（不把空串当草案回传）', async () => {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(FULL_PROJECT_DOC), 'utf8');
    runAgentWithExplicitSystem.mockResolvedValue({ content: '   ' });
    const result =
      dispatchEpisodePlannerTool !== undefined
        ? await dispatchEpisodePlannerTool.execute({ intent: 'I' }, ctx)
        : null;
    expect(result?.output).toContain('空草案');
    expect(result?.metadata).toMatchObject({ ok: false, reason: 'empty-output' });
  });
});

describe('allowedTools 白名单（对齐 + owns 契约边界）', () => {
  it('两白名单与 registry 注册对齐（每个 id 都已注册——runChildAgentWithExplicitSystem 按注册过滤）', () => {
    const registered = new Set(registry.all().map((t) => t.id));
    for (const id of [...STORY_PLANNER_ALLOWED_TOOLS, ...EPISODE_PLANNER_ALLOWED_TOOLS]) {
      expect(registered.has(id), `whitelist id "${id}" must be registered`).toBe(true);
    }
  });

  it('story-planner 白名单 = owns 契约两件 + 全量核心只读工具面 + assess_visual_opportunities + 只读创作智库 skill 族，不含越权写/派发工具', () => {
    expect(STORY_PLANNER_ALLOWED_TOOLS).toEqual([
      'outline_update',
      'scene_graph_update',
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
      'query_world_tables',
      'card_schema_read',
      'parse_document',
      'analyze_image',
      'assess_visual_opportunities',
      'skill',
      'skill_resource_list',
      'skill_resource_read',
    ]);
    for (const forbidden of [
      'write_file',
      'chapter_write',
      'episode_outlines_update',
      'growth_curve_update',
      'pacing_curve_update',
      'emotion_curve_update',
      'memory_update',
      'git_commit',
      'spawn_agent',
      'dispatch_researcher',
      'write_chapter',
      'dispatch_story_planner',
    ]) {
      expect(STORY_PLANNER_ALLOWED_TOOLS).not.toContain(forbidden);
    }
  });

  it('episode-planner 白名单不含 scene_graph_update（GAP-1）+ 全量核心只读工具面 + assess_visual_opportunities + 只读创作智库 skill 族', () => {
    expect(EPISODE_PLANNER_ALLOWED_TOOLS).toEqual([
      'episode_outlines_update',
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
      'query_world_tables',
      'card_schema_read',
      'parse_document',
      'analyze_image',
      'assess_visual_opportunities',
      'skill',
      'skill_resource_list',
      'skill_resource_read',
    ]);
    for (const forbidden of [
      'scene_graph_update',
      'outline_update',
      'write_file',
      'chapter_write',
      'spawn_agent',
      'write_chapter',
      'dispatch_researcher',
      'dispatch_episode_planner',
    ]) {
      expect(EPISODE_PLANNER_ALLOWED_TOOLS).not.toContain(forbidden);
    }
  });

  it('P1-3：story-planner/episode-planner 补全 taboos/userConstraints/world_state_snapshot/atlas/promise_registry 上下文', () => {
    const richDoc = {
      ...FULL_PROJECT_DOC,
      creative_brief: {
        ...FULL_PROJECT_DOC.creative_brief,
        taboos: ['禁止主角突然圣母原谅仇敌'],
        userConstraints: ['每卷不超过30章'],
      },
      world_state_snapshot: { subjects: [{ id: 'c1', location: '北境' }] },
      atlas: {
        objects: { o1: { objectId: 'o1', title: '北境军营', kind: 'settlement' } },
        connections: {},
      },
      promise_registry: { promises: [{ id: 'p1', title: '旧玉坠', status: 'open' }], beats: [] },
    };
    const sVars = buildStoryPlannerVars('续写卷二', richDoc);
    expect(sVars.outline_v2).toContain('卷一');
    expect(sVars.taboos).toContain('禁止主角突然圣母原谅仇敌');
    expect(sVars.userConstraints).toContain('每卷不超过30章');
    expect(sVars.world_state_snapshot).toContain('北境');
    expect(sVars.atlas).toContain('北境军营');

    const eVars = buildEpisodePlannerVars('规划第5集', richDoc);
    expect(eVars.world_setting).toContain('灵气复苏后的废土');
    expect(eVars.world_state_snapshot).toContain('北境');
    expect(eVars.atlas).toContain('北境军营');
    expect(eVars.promise_registry).toContain('旧玉坠');
  });

  it('builtin.ts 注册对齐：两工具 id 均已注册', () => {
    expect(registry.get('dispatch_story_planner')?.id).toBe('dispatch_story_planner');
    expect(registry.get('dispatch_episode_planner')?.id).toBe('dispatch_episode_planner');
  });
});

describe('规划 yaml 契约（ADR-4 单契约源 + GAP-2 微调）', () => {
  it('story-planner system 含 GAP-2 微调句：requirement 已给作者确认结论时按结论直接产出', async () => {
    const { system } = await loadAgentPrompt(STORY_PLANNER_ROLE);
    // loadAgentPrompt 文件缺失/损坏静默降级空串——断言非空守「子 agent 拿到空任务」静默失败。
    expect(system.length).toBeGreaterThan(100);
    expect(system).toContain('已给出作者确认的选型结论时，按结论直接产出');
    expect(system).toContain('不要再等待确认');
  });

  it('episode-planner 加载非降级：system 含分集协议硬规矩 + userTemplate 末行指向 episode_outlines_update', async () => {
    const { system, userTemplate } = await loadAgentPrompt(EPISODE_PLANNER_ROLE);
    expect(system.length).toBeGreaterThan(100);
    expect(system).toContain('phase_ref');
    expect(system).toContain('赘集');
    expect(userTemplate).toContain('episode_outlines_update');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8.6 BMad CR patches（CR-001 / CR-006 / CR-010 / CR-016 / CR-018）
// ─────────────────────────────────────────────────────────────────────────────

describe('BMad CR patches — dispatch-planners', () => {
  it('CR-001：episode vars 读 outline_v2 真键——盘上只有旧 `outline` 键时不再误供大纲（旧代码读错键恒空）', () => {
    // 只有 schema 真键 outline_v2 的文档：var outline = 其扁平 KV 序列化。
    const vars = buildEpisodePlannerVars('I', { outline_v2: { phases: [{ id: 'p1' }] } });
    expect(vars.outline).toBe(formatCompactPromptKv({ phases: [{ id: 'p1' }] }));
    // 旧错键 `outline`（schema 无此键）不再是数据源——存在也不读（防键名漂移回退）。
    const legacyOnly = buildEpisodePlannerVars('I', { outline: { phases: [{ id: 'legacy' }] } });
    expect(legacyOnly.outline).toBe('');
  });

  it('CR-006：intent 纯空白串被 schema 拒（trim 校验——空需求不照派规划员白烧全程）', () => {
    for (const tool of [dispatchStoryPlannerTool, dispatchEpisodePlannerTool]) {
      expect(tool.parameters.safeParse({ intent: '' }).success).toBe(false);
      expect(tool.parameters.safeParse({ intent: '   \n\t ' }).success).toBe(false);
      expect(tool.parameters.safeParse({ intent: '正常意图' }).success).toBe(true);
      // trim transforms：首尾空白被剥后合法（中间空白保留）。
      expect(tool.parameters.parse({ intent: '  带首尾空白  ' }).intent).toBe('带首尾空白');
    }
  });

  it('CR-018：intent 长度上限 8000（LLM 失控超长不直进子 agent prompt）', () => {
    for (const tool of [dispatchStoryPlannerTool, dispatchEpisodePlannerTool]) {
      expect(tool.parameters.safeParse({ intent: 'x'.repeat(8000) }).success).toBe(true);
      expect(tool.parameters.safeParse({ intent: 'x'.repeat(8001) }).success).toBe(false);
    }
  });

  it('CR-010：serializeDocField 每 var cap 120000 字符 + 截断尾标注（Wave 6B 放宽规划上限）', () => {
    // 构造超 120000 字符的结构化字段（growth_curve 序列化超限）。
    const hugeCurve = Array.from({ length: 2400 }, (_, i) => ({
      character_id: `char-${i}`,
      start_state: '很长的状态描述'.repeat(8),
      turning_points: [],
    }));
    const truncated = buildEpisodePlannerVars('I', { growth_curve: hugeCurve }).growth_curve;
    // 截断保头 120000 + 尾标注；总长 = cap + 标注行（原始形态确实超限的前提由 cap+标注长度隐含）。
    const note = '\n…（已达单字段安全上限，仅保留前 120000 字符）';
    expect(truncated.length).toBe(120000 + note.length);
    expect(truncated.endsWith(note)).toBe(true);
    // 未超限字段原样（无标注）。
    const small = buildEpisodePlannerVars('I', { growth_curve: [] });
    expect(small.growth_curve).toBe('[]');
  });

  it('CR-016：projectPath 异常（path.join 同步 throw）走 graceful 不穿出（project-unreadable）', async () => {
    const runAgentWithExplicitSystem =
      vi.fn<NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>>();
    const ctx = {
      sessionId: 'leader-1',
      // 非 string projectPath——path.join 抛 ERR_INVALID_ARG_TYPE，须被 try 捕获走 graceful。
      projectPath: undefined as unknown as string,
      abort: new AbortController().signal,
      skillExecutor: plannerExecutor(runAgentWithExplicitSystem),
    };
    const result = await dispatchStoryPlannerTool.execute({ intent: 'I' }, ctx);
    expect(result.metadata).toMatchObject({ ok: false, reason: 'project-unreadable' });
    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled();
  });
});

describe('Wave 8A.2 — 分层 craftGuide + V3 商业定盘/波动分布标尺/中观单元生态注入', () => {
  it('craftGuide 拆分为专卷级 STORY_PLANNER_CRAFT_GUIDE 与单章级 EPISODE_PLANNER_CRAFT_GUIDE + 兼容别名', async () => {
    const { STORY_PLANNER_CRAFT_GUIDE, EPISODE_PLANNER_CRAFT_GUIDE, CRAFT_GUIDE } = await import(
      '../src/engine/craftGuide'
    );

    expect(CRAFT_GUIDE).toBe(STORY_PLANNER_CRAFT_GUIDE);
    // 修复旧版 :29 错将六步法映成整卷高潮：明确归属 3–10 章 StoryUnit
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('StoryUnit');
    expect(STORY_PLANNER_CRAFT_GUIDE).not.toContain('每卷 climax 须闭环');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('map_power_ceiling');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('map_change_precursors');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('tool_faction_refs');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('side_profession_relief');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('supplies_prerequisite_for');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('anti_block_lock');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('anti_deflation_renewal');
    expect(STORY_PLANNER_CRAFT_GUIDE).toContain('五族 22 型');

    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('setup');
    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('escalate');
    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('climax');
    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('harvest');
    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('climax_stakes_card');
    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('精选 1–2 项');
    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('expectation_anchor_refs');
    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('selling_point_beat');
    expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('freeform_override');
  });

  it('dispatch-planners 向 story-planner 与 episode-planner 注入 V3 商业定盘、波动分布标尺（非单一均值）与 StoryUnit/Atlas 生态', async () => {
    const { EPISODE_PLANNER_CRAFT_GUIDE, STORY_PLANNER_CRAFT_GUIDE } = await import(
      '../src/engine/craftGuide'
    );
    const v3Doc = {
      ...FULL_PROJECT_DOC,
      creative_brief: {
        ...FULL_PROJECT_DOC.creative_brief,
        core_selling_point: '废土炼器师以旧时代工业蓝图降维打击仙门世家',
        reader_desire_substitute: '工具欲',
        primary_plot_modes: ['建设养成', '博弈谋略'],
        structure_strictness: 'balanced_organic',
        plot_ruler_profile: {
          label: '自定玄幻工业标尺',
          source: 'decon_derived',
          compressionToReboundRatioBand: {
            min: 0.4,
            p25: 0.6,
            p75: 1.3,
            max: 2.0,
            variance_note: '小发明 2–3 章快爽，大工坊决战前宜蓄压 4–5 章',
          },
          unitChapterSpanBand: {
            min: 3,
            p25: 4,
            p75: 8,
            max: 12,
            variance_note: '日常技术改造短单元与宗门围剿长单元交错',
          },
          sellingPointMaxStarvationChapters: 4,
          goldenOpeningMaxNamedChars: 5,
        },
      },
      outline_v2: {
        phases: [
          {
            id: 'p1',
            title: '卷一·废矿起炉',
            map_power_ceiling: '筑基初期',
            map_change_precursors: {
              next_map_hint: '天枢城采购使现身',
              current_map_exhausted: '黑铁矿脉枯竭且矿主宿怨了结',
              protagonist_ready: '完成一号蒸汽灵炉定型',
            },
            tool_faction_refs: ['org-auction'],
            side_profession_relief: '古法铸铁与灵械修理',
            story_units: [
              {
                id: 'u1',
                title: '黑铁炉试火',
                estimated_episodes: 5,
                plot_mode: '建设养成',
                six_steps: {
                  incident: '矿区克扣口粮',
                  desire: '三天内造出高压风箱换取自由',
                  obstacle: '监工封锁铁料库',
                  solution: '利用废弃矿道残件与信息差走黑市',
                  climax_twist: '当众点炉试压反逼监工让利',
                  harvest_hook: '引来天枢城暗探盯梢',
                },
                supplies_prerequisite_for: ['u2'],
                anti_block_lock: {
                  conflict_category: '资源利益类矛盾',
                  obstacle_category: '人为暴力阻碍',
                  solution_source: '能力·装备工具',
                  solution_asset_refs: ['prop-blueprint'],
                },
                anti_deflation_renewal: {
                  next_desire_seed: '暗探携通缉令封锁矿口',
                  renewal_type: 'new_threat',
                },
              },
            ],
          },
        ],
      },
      atlas: {
        objects: {
          o1: {
            objectId: 'o1',
            title: '黑铁旧矿区',
            kind: 'region',
            progressionTier: '练气至筑基初期',
          },
        },
        connections: {},
      },
      asset_cards: [
        { id: 'c1', type: 'character', name: '阿米娅' },
        {
          id: 'org-auction',
          type: 'organization',
          name: '灰鸦黑市拍卖行',
          narrativeRole: '工具势力',
          summary: '灰区物资交易枢纽',
        },
      ],
    };

    const sVars = buildStoryPlannerVars('续写卷一', v3Doc);
    const eVars = buildEpisodePlannerVars('切分卷一集纲', v3Doc);

    // 1. 商业定盘 + structure_strictness
    for (const vars of [sVars, eVars]) {
      expect(vars.commercialBrief).toContain(
        'core_selling_point: 废土炼器师以旧时代工业蓝图降维打击仙门世家',
      );
      expect(vars.commercialBrief).toContain('reader_desire_substitute: 工具欲');
      expect(vars.commercialBrief).toContain('primary_plot_modes: 建设养成 博弈谋略');
      expect(vars.commercialBrief).toContain('structure_strictness: balanced_organic');

      // 2. PlotRuler 波动分布区间（含 min/p25/p75/max + variance_note，不含单一均值死线）
      expect(vars.plotRuler).toContain('compressionToReboundRatioBand:');
      expect(vars.plotRuler).toMatch(
        /compressionToReboundRatioBand:[\s\S]*min:\s*0\.4[\s\S]*p25:\s*0\.6[\s\S]*p75:\s*1\.3[\s\S]*max:\s*2\b/,
      );
      expect(vars.plotRuler).toContain('小发明');
      expect(vars.plotRuler).toMatch(
        /unitChapterSpanBand:[\s\S]*min:\s*3[\s\S]*p25:\s*4[\s\S]*p75:\s*8[\s\S]*max:\s*12\b/,
      );
      expect(vars.plotRuler).not.toMatch(/\bmean\s*:/);
      expect(vars.plotRuler).not.toMatch(/\baverage\s*:/);
      expect(vars.plotRuler).toContain('单一均值死线');

      // 3. StoryUnit 六步 + 阶段战力上限/工具势力/Atlas 地点层级
      expect(vars.storyUnitsContext).toMatch(/id:\s*u1\b/);
      expect(vars.storyUnitsContext).toContain('climax_twist: 当众点炉试压反逼监工让利');
      expect(vars.storyUnitsContext).toContain('solution_source: 能力·装备工具');
      expect(vars.storyUnitsContext).toContain('map_power_ceiling: 筑基初期');
      expect(vars.storyUnitsContext).toContain('side_profession_relief: 古法铸铁与灵械修理');
      expect(vars.storyUnitsContext).toMatch(/progressionTier:\s*练气至筑基初期/);
      expect(vars.storyUnitsContext).toMatch(/name:\s*灰鸦黑市拍卖行/);
    }

    // 4. 分层 craftGuide 正确分流
    expect(sVars.craftGuide).toBe(STORY_PLANNER_CRAFT_GUIDE);
    expect(eVars.craftGuide).toBe(EPISODE_PLANNER_CRAFT_GUIDE);

    // 5. 两份 Planner YAML 均明示错落变奏与允许惨胜/留白/非完美收束
    const storyPrompt = await loadAgentPrompt(STORY_PLANNER_ROLE);
    const epPrompt = await loadAgentPrompt(EPISODE_PLANNER_ROLE);
    for (const p of [storyPrompt, epPrompt]) {
      expect(p.system).toContain('错落变奏');
      expect(p.system).toContain('惨胜');
      expect(p.system).toContain('留白');
      expect(p.system).toContain('非完美收束');
    }
  });

  it('未配置 plot_ruler_profile 时按 genre_tags 自动回退流派预设分布区间', () => {
    const vars = buildEpisodePlannerVars('分集', {
      creative_brief: {
        rawRequirement: '悬疑探案',
        genre_tags: ['悬疑'],
      },
    });
    expect(vars.plotRuler).toMatch(/source:\s*genre_preset_inferred/);
    expect(vars.plotRuler).toMatch(/presetKey:\s*mystery/);
    expect(vars.plotRuler).toMatch(
      /unitChapterSpanBand:[\s\S]*min:\s*\d+(?:\.\d+)?[\s\S]*p25:\s*\d+(?:\.\d+)?[\s\S]*p75:\s*\d+(?:\.\d+)?[\s\S]*max:\s*\d+(?:\.\d+)?/,
    );
  });
});
