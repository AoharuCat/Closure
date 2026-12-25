import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { SkillExecutorRef, ToolContext } from '../src/types';
import {
  EPISODE_PLANNER_ROLE,
  STORY_PLANNER_ROLE,
  dispatchEpisodePlannerTool,
  dispatchStoryPlannerTool,
} from '../src/tool/dispatch-planners';
import {
  ASSET_ARCHITECT_ALLOWED_TOOLS,
  ASSET_ARCHITECT_ROLE,
  buildAssetArchitectVars,
  dispatchAssetArchitectTool,
} from '../src/tool/dispatch-asset-architect';
import {
  PLANNER_DISPATCH_AUTO_EXPAND_TOOL_IDS,
  inferAutoExpandedDisclosureTools,
} from '../src/tool/progressiveDisclosure';
import {
  COLD_START_PLANNER_TOOLS,
  inferColdStartAutoExpandedTools,
} from '../src/runtime/workflow/coldStartRouting';
import { buildRuntimeSystemPrompt } from '../src/runtime/workflow/systemPrompt';
import { loadSkillFromDir } from '../src/skill/loadSkillFromDir';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { rmBestEffort } from './rmBestEffort';

registerBuiltinTools();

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

const SAMPLE_PROJECT_DOC = {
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

describe('三大无头专职规划 Agent 接线、4 死壳清零、全链路可达性与中性子代理基座', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const promptsDir = path.resolve(testDir, '..', 'prompts');
  const skillsRoot = path.resolve(testDir, '../../client/shell/resources/skills');

  it('1. asset-architect-agent.yaml 可加载、模板变量 1:1 对齐、已注册且三规划员均清洗 intent 人设口癖', async () => {
    const prompt = await loadAgentPrompt(ASSET_ARCHITECT_ROLE);
    expect(prompt.system).toContain('无头专职设定架构师');
    expect(prompt.system).toContain('零聊天人设');

    const storyPrompt = await loadAgentPrompt(STORY_PLANNER_ROLE);
    const epPrompt = await loadAgentPrompt(EPISODE_PLANNER_ROLE);
    expect(storyPrompt.system).toContain('零聊天人设');
    expect(epPrompt.system).toContain('零聊天人设');

    const vars = buildAssetArchitectVars(
      '本喵帮主人建好第一卷主角与对手角色卡喵~',
      SAMPLE_PROJECT_DOC,
      '冷峻克制',
    );
    const templateVars = templateVarsOf(prompt.userTemplate);
    expect(templateVars.length).toBeGreaterThan(0);
    for (const key of templateVars) {
      expect(Object.hasOwn(vars, key), `asset-architect vars missing key "${key}"`).toBe(true);
    }
    expect(vars.requirement).not.toContain('本喵');
    expect(vars.requirement).not.toContain('喵~');
    expect(vars.requirement).toContain('第一卷主角与对手角色卡');

    expect(registry.get('dispatch_asset_architect')?.id).toBe('dispatch_asset_architect');
    for (const id of ASSET_ARCHITECT_ALLOWED_TOOLS) {
      expect(
        registry.getPublic(id),
        `allowed tool "${id}" must exist in public registry`,
      ).toBeDefined();
    }

    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'asset-architect-dispatch-'));
    try {
      writeFileSync(
        path.join(projectPath, 'project.yaml'),
        JSON.stringify(SAMPLE_PROJECT_DOC),
        'utf8',
      );
      const runAgentWithExplicitSystem = vi.fn<
        NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>
      >(async () => ({
        content: '已按中性任务单完成结构化落盘。',
      }));
      const ctx: ToolContext = {
        sessionId: 'leader-track-b',
        projectPath,
        abort: new AbortController().signal,
        skillExecutor: plannerExecutor(runAgentWithExplicitSystem),
      };

      const dirtyIntent = '主人，本喵整理好了第一卷核心规划喵~';
      await dispatchStoryPlannerTool.execute({ intent: dirtyIntent }, ctx);
      await dispatchEpisodePlannerTool.execute({ intent: dirtyIntent }, ctx);
      const assetRes = await dispatchAssetArchitectTool.execute({ intent: dirtyIntent }, ctx);

      expect(assetRes.metadata).toMatchObject({ ok: true });
      expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(3);
      for (const call of runAgentWithExplicitSystem.mock.calls) {
        const passedVars = call[2] as Record<string, string>;
        expect(passedVars.requirement).not.toContain('本喵');
        expect(passedVars.requirement).not.toContain('喵~');
        expect(passedVars.requirement).toContain('第一卷核心规划');
      }
      expect(runAgentWithExplicitSystem.mock.calls[2]![1]).toBe(ASSET_ARCHITECT_ROLE);
      expect(runAgentWithExplicitSystem.mock.calls[2]![3]!.allowedTools).toEqual([
        ...ASSET_ARCHITECT_ALLOWED_TOOLS,
      ]);
    } finally {
      rmBestEffort(projectPath);
    }
  });

  it('2. 规划/大纲/黄金三章/人物卡/世界观意图自动展开三大规划员，且冷启动路由纳入三规划员', () => {
    const planningPrompts = [
      '帮我搭一下第一卷的大纲和分场结构',
      '我们来规划黄金三章的集纲节奏',
      '帮我建主角班底的人物卡和势力关系网',
      '完善这套架空世界观和角色成长弧',
    ];
    for (const userText of planningPrompts) {
      const expanded = inferAutoExpandedDisclosureTools({ userText });
      for (const toolId of PLANNER_DISPATCH_AUTO_EXPAND_TOOL_IDS) {
        expect(expanded, `prompt "${userText}" should auto-expand ${toolId}`).toContain(toolId);
      }
    }

    const coldStartExpanded = inferColdStartAutoExpandedTools({
      isColdStart: true,
      preset: 'backbone',
      creationMode: false,
      userText: '我想开一本末世废土长篇',
    });
    for (const toolId of COLD_START_PLANNER_TOOLS) {
      expect(coldStartExpanded).toContain(toolId);
    }
  });

  it('3. 9 个主流规划 Skill 的 allowed-tools 均放行对应无头专职规划员', async () => {
    const expectations: ReadonlyArray<{ skill: string; requiredDispatchTools: readonly string[] }> =
      [
        {
          skill: 'opening-three-chapters-optimizer',
          requiredDispatchTools: [
            'dispatch_story_planner',
            'dispatch_episode_planner',
            'dispatch_asset_architect',
          ],
        },
        {
          skill: 'screenwriting-craft',
          requiredDispatchTools: [
            'dispatch_story_planner',
            'dispatch_episode_planner',
            'dispatch_asset_architect',
          ],
        },
        {
          skill: 'six-step-method',
          requiredDispatchTools: ['dispatch_story_planner', 'dispatch_episode_planner'],
        },
        {
          skill: 'character-architect',
          requiredDispatchTools: ['dispatch_asset_architect'],
        },
        {
          skill: 'character-craft-architect',
          requiredDispatchTools: ['dispatch_asset_architect'],
        },
        {
          skill: 'narrative-depth-architect',
          requiredDispatchTools: ['dispatch_story_planner', 'dispatch_asset_architect'],
        },
        {
          skill: 'scene-storycraft-director',
          requiredDispatchTools: [
            'dispatch_story_planner',
            'dispatch_episode_planner',
            'dispatch_asset_architect',
          ],
        },
        {
          skill: 'world-system-architect',
          requiredDispatchTools: ['dispatch_asset_architect'],
        },
        {
          skill: 'cold-start-backbone',
          requiredDispatchTools: [
            'dispatch_story_planner',
            'dispatch_episode_planner',
            'dispatch_asset_architect',
          ],
        },
      ];

    for (const { skill, requiredDispatchTools } of expectations) {
      const loaded = await loadSkillFromDir(path.join(skillsRoot, skill), 'bundled');
      expect(loaded.kind, `${skill} must load`).toBe('loaded');
      if (loaded.kind !== 'loaded') continue;
      for (const toolId of requiredDispatchTools) {
        expect(
          loaded.skill.allowedTools ?? [],
          `${skill} allowed-tools must include ${toolId}`,
        ).toContain(toolId);
      }
    }
  });

  it('4. neutralSpecialistBase: true 彻底剥离可露希尔/Closure 陪伴基座头', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'neutral-base-'));
    try {
      const prompt = await buildRuntimeSystemPrompt(
        {
          id: 'child-neutral-test',
          projectPath,
          status: 'idle',
          permissionMode: 'execution',
          behaviorMode: 'normal',
          creationMode: false,
          messages: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        [],
        { skills: [], byName: new Map() },
        { includeSkills: false, neutralSpecialistBase: true },
      );
      expect(prompt).not.toContain('可露希尔');
      expect(prompt).not.toContain('Closure');
      expect(prompt).not.toContain('writing companion');
      expect(prompt).toContain('headless specialist subagent');
    } finally {
      rmBestEffort(projectPath);
    }
  });

  it('5. 4 个 100% 死亡空壳 YAML 已物理清零', () => {
    for (const deadFile of [
      'intake-agent.yaml',
      'asset-loader-agent.yaml',
      'chapter-task-agent.yaml',
      'continuity-memory-agent.yaml',
    ]) {
      expect(existsSync(path.join(promptsDir, deadFile)), `${deadFile} must be removed`).toBe(
        false,
      );
    }
    expect(existsSync(path.join(promptsDir, 'asset-architect-agent.yaml'))).toBe(true);
  });
});
