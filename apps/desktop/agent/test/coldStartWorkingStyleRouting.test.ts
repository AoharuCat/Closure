import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeDialoguePorts, PiNativeToolSpec } from '@closure/shared-contracts';
import { computePipelineStage } from '@closure/shared-contracts/agent-tools';
import { buildSkillCatalog, listMethodologies, setBundledSkillsRoots } from '../src/skill/catalog';
import { checkMethodologyConsistency } from '../src/skill/methodology';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  buildProgressiveMcpToolSurface,
  clearExpandedToolsForSession,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
} from '../src/tool/progressiveDisclosure';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { buildSessionStateSnapshot } from '../src/runtime/workflow/sessionStateNote';
import { buildMainRunConfig } from '../src/runtime/workflow/systemPrompt';
import { listConsistentMethodologies } from '../src/runtime/workflow/systemPromptCouncilAndSkills';
import {
  buildColdStartGuidanceBlock,
  COLD_START_BASE_TOOLS,
  COLD_START_COUNCIL_TOOLS,
  COLD_START_DEEP_INQUIRY_AND_BOARD_TOOLS,
  COLD_START_RESEARCH_TOOLS,
  COLD_START_SKILL_NAMES,
  inferColdStartAutoExpandedTools,
  isProjectInColdStartPhase,
  resolveColdStartSkillName,
  resolveWorkingStylePreset,
} from '../src/runtime/workflow/coldStartRouting';
import type { PipelineStageLeaderInfo } from '../src/runtime/workflow/types';
import type { SessionState } from '../src/types';
import { BUNDLED_SKILLS_ROOT } from './methodology-seed-test-utils';
import { rmBestEffort } from './rmBestEffort';

function makePipelineStage(overrides?: {
  coldStart?: boolean;
  hasInspirationRecorded?: boolean;
  outlinePhaseCount?: number;
  sceneNodeCount?: number;
  episodeCount?: number;
  preferences?: PipelineStageLeaderInfo['preferences'];
  preferencesParseFailed?: boolean;
  genreTags?: string[];
  commitments?: PipelineStageLeaderInfo['commitments'];
}): PipelineStageLeaderInfo {
  const preferences = overrides?.preferences;
  const facts = computePipelineStage({
    metaName: '新书测试',
    rawRequirement: overrides?.hasInspirationRecorded
      ? '一个关于旧世界遗迹与多阵营博弈的长篇奇幻故事'
      : undefined,
    assetCards: undefined,
    worldSetting: undefined,
    outlinePhases: overrides?.outlinePhaseCount
      ? Array.from({ length: overrides.outlinePhaseCount }, (_, idx) => ({ id: `p-${idx + 1}` }))
      : undefined,
    sceneNodes: overrides?.sceneNodeCount
      ? Array.from({ length: overrides.sceneNodeCount }, (_, idx) => ({ id: `s-${idx + 1}` }))
      : undefined,
    growthCurveRaw: undefined,
    episodeOutlines: overrides?.episodeCount
      ? Array.from({ length: overrides.episodeCount }, (_, idx) => ({
          id: `ep-${idx + 1}`,
          index: idx,
          title: `第${idx + 1}集`,
        }))
      : undefined,
    creativePreferences: preferences,
    settingsPresent: false,
  });

  return {
    facts:
      overrides?.coldStart !== undefined ? { ...facts, coldStart: overrides.coldStart } : facts,
    preferences,
    preferencesParseFailed: overrides?.preferencesParseFailed ?? false,
    genreTags: overrides?.genreTags ?? [],
    commitments: overrides?.commitments ?? [],
    briefParseFailed: false,
    rawRequirement: overrides?.hasInspirationRecorded
      ? '一个关于旧世界遗迹与多阵营博弈的长篇奇幻故事'
      : undefined,
  };
}

function makeSyntheticSession(
  projectPath: string,
  overrides?: Partial<SessionState>,
): SessionState {
  return {
    id: 'cold-start-test-session',
    projectPath,
    status: 'idle',
    permissionMode: 'execution',
    behaviorMode: 'normal',
    creationMode: false,
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('Cold-Start 3-Tier Working Style Skills & Turn-1 Tool Routing', () => {
  let projectPath = '';
  let homePath = '';
  const expandedSessionIds: string[] = [];

  beforeEach(() => {
    if (!existsSync(BUNDLED_SKILLS_ROOT)) {
      throw new Error(`bundled skills root not found at "${BUNDLED_SKILLS_ROOT}"`);
    }
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-cold-start-routing-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'closure-cold-start-home-'));
    setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    registry.__clearForTest();
    registerBuiltinTools();
    setTaskSlotResolver(() => ({ keyId: 'k-test', modelId: 'm-test' }));
  });

  afterEach(async () => {
    setBundledSkillsRoots([]);
    setTaskSlotResolver(null);
    for (const sid of expandedSessionIds.splice(0)) {
      clearExpandedToolsForSession(sid);
    }
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
  });

  it('1. loads all 3 bundled cold-start-* skills via real buildSkillCatalog with zero consistency issues, zero warnings, and zero pollution of listConsistentMethodologies', async () => {
    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const catalog = await buildSkillCatalog(projectPath);
    const allMethodologies = listMethodologies(catalog).map((s) => s.name);
    const consistentMethodologies = listConsistentMethodologies(catalog).map((s) => s.name);

    for (const name of COLD_START_SKILL_NAMES) {
      const skill = catalog.byName.get(name);
      expect(skill, `bundled skill "${name}" should be loaded`).toBeDefined();
      expect(skill?.source).toBe('bundled');
      expect(skill?.kind).toBeUndefined();
      expect(skill?.prompt.trim().length).toBeGreaterThan(200);
      expect(checkMethodologyConsistency(skill!)).toEqual([]);
      expect(allMethodologies).not.toContain(name);
      expect(consistentMethodologies).not.toContain(name);
    }

    // Ensure no near-miss frontmatter warning or methodology consistency warning fired for any cold-start-* skill
    const relevantWarnings = warnSpy.mock.calls.filter((args) =>
      JSON.stringify(args).includes('cold-start-'),
    );
    expect(relevantWarnings).toEqual([]);
  });

  it('2. resolves all 4 NewProjectDialog creative_preferences presets and custom combinations deterministically', () => {
    // Exact 4 presets from NewProjectDialog.tsx
    expect(
      resolveWorkingStylePreset({
        outline_depth: 'chapter',
        arc_timing: 'upfront',
        world_depth: 'upfront',
        character_depth: 'full',
      }),
    ).toBe('thorough');

    expect(
      resolveWorkingStylePreset({
        outline_depth: 'volume',
        arc_timing: 'upfront',
        world_depth: 'shell',
        character_depth: 'framework',
      }),
    ).toBe('backbone');

    expect(
      resolveWorkingStylePreset({
        outline_depth: 'skeleton',
        arc_timing: 'as_you_go',
        world_depth: 'shell',
        character_depth: 'framework',
      }),
    ).toBe('lightweight');

    expect(resolveWorkingStylePreset(undefined)).toBe('unset');
    expect(resolveWorkingStylePreset({})).toBe('unset');
    expect(resolveWorkingStylePreset({ note: '随便你定' })).toBe('unset');

    // Custom mixed combinations
    expect(
      resolveWorkingStylePreset({
        outline_depth: 'volume',
        arc_timing: 'upfront',
        world_depth: 'upfront',
        character_depth: 'full',
      }),
    ).toBe('thorough');
    expect(resolveWorkingStylePreset({ outline_depth: 'skeleton', world_depth: 'shell' })).toBe(
      'lightweight',
    );
    expect(resolveWorkingStylePreset({ arc_timing: 'upfront' })).toBe('backbone');

    // Skill name mapping
    expect(resolveColdStartSkillName('thorough')).toBe('cold-start-thorough');
    expect(resolveColdStartSkillName('backbone')).toBe('cold-start-backbone');
    expect(resolveColdStartSkillName('lightweight')).toBe('cold-start-lightweight');
    expect(resolveColdStartSkillName('unset')).toBeNull();
  });

  it('3 & 4. builds differentiated cold-start guidance for thorough / backbone / lightweight / unset with Plan A, Deep Inquiry, Council, Research & hard prohibitions', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const coldStage = makePipelineStage({ coldStart: true });

    const thoroughCreationOn = buildColdStartGuidanceBlock({
      preset: 'thorough',
      pipelineStage: coldStage,
      catalog,
      creationMode: true,
    });
    const thoroughCreationOff = buildColdStartGuidanceBlock({
      preset: 'thorough',
      pipelineStage: coldStage,
      catalog,
      creationMode: false,
    });
    const backboneBlock = buildColdStartGuidanceBlock({
      preset: 'backbone',
      pipelineStage: coldStage,
      catalog,
      creationMode: false,
    });
    const lightweightBlock = buildColdStartGuidanceBlock({
      preset: 'lightweight',
      pipelineStage: coldStage,
      catalog,
      creationMode: false,
    });
    const unsetBlock = buildColdStartGuidanceBlock({
      preset: 'unset',
      pipelineStage: coldStage,
      catalog,
      creationMode: false,
    });

    // All 4 blocks exist and are meaningfully distinct
    expect(thoroughCreationOn).toBeTruthy();
    expect(backboneBlock).toBeTruthy();
    expect(lightweightBlock).toBeTruthy();
    expect(unsetBlock).toBeTruthy();
    expect(new Set([thoroughCreationOn, backboneBlock, lightweightBlock, unsetBlock]).size).toBe(4);

    // Thorough: Plan A draft, Deep Inquiry v2, Council, External Research, and hard bans
    expect(thoroughCreationOn).toContain(
      '当前开书工作档位引导 · 深谋远虑（skill: cold-start-thorough）',
    );
    expect(thoroughCreationOn).toContain('workbench_write_draft');
    expect(thoroughCreationOn).toContain('<DEEP_INQUIRY_PROPOSAL>');
    expect(thoroughCreationOn).toContain('deep_inquiry_start');
    expect(thoroughCreationOn).toContain('deep_inquiry_read');
    expect(thoroughCreationOn).toContain('deep_inquiry_apply');
    expect(thoroughCreationOn).toContain('workbench_plan_discussion');
    expect(thoroughCreationOn).toContain('dispatch_council_member');
    expect(thoroughCreationOn).toContain('dispatch_researcher');
    expect(thoroughCreationOn).toContain('request_deep_research');
    expect(thoroughCreationOn).toContain('wiki_search');
    expect(thoroughCreationOn).toContain('web_search');
    expect(thoroughCreationOn).toContain('严禁未定格局先催开场戏');
    expect(thoroughCreationOn).toContain('严禁过早催促 `write_chapter`');
    expect(thoroughCreationOn).toContain('已开启「创作模式」');

    // Creation mode off truthfulness
    expect(thoroughCreationOff).toContain('当前未开启「创作模式」');
    expect(thoroughCreationOff).toContain('card_board_dispatch');

    // Backbone: 3-5 turns, two-stage light cold start, defer non-vol-1 lore
    expect(backboneBlock).toContain(
      '当前开书工作档位引导 · 骨架先行（skill: cold-start-backbone）',
    );
    expect(backboneBlock).toContain('3–5 轮');
    expect(backboneBlock).toContain('workbench_write_draft');
    expect(backboneBlock).toContain('第一卷');
    expect(backboneBlock).toContain('两段式轻冷启动');
    expect(backboneBlock).toContain('严禁拖成百科编纂');

    // Lightweight: protect writing impulse, seed cards quality floor, bans before Ch 1
    expect(lightweightBlock).toContain(
      '当前开书工作档位引导 · 轻装上阵（skill: cold-start-lightweight）',
    );
    expect(lightweightBlock).toContain('一句话种子卡');
    expect(lightweightBlock).toContain('严禁在第一章开写前逼问多卷大纲');
    expect(lightweightBlock).toContain('严禁在第一章开写前逼问完整人物成长弧');
    expect(lightweightBlock).toContain('严禁铺陈厚重世界百科');
    expect(lightweightBlock).toContain('严禁未经作者明确要求拉起全书级深度推演或重型多轮议会');

    // Unset: natural handoff without triggering CR-013 '还没问过' collision
    expect(unsetBlock).toContain('当前开书工作档位引导 · 稍后再定');
    expect(unsetBlock).not.toContain('还没问过');
    expect(unsetBlock).not.toContain('还没有的站');
  });

  it('5. inferColdStartAutoExpandedTools expands Deep Inquiry, board, research & (only in creationMode) council on Turn 1 without violating CREATION_MODE_ONLY_TOOLS', () => {
    // Thorough + creationMode ON
    const thoroughOn = inferColdStartAutoExpandedTools({
      isColdStart: true,
      preset: 'thorough',
      creationMode: true,
      userText: '我想写一本架空帝国权谋奇幻小说',
    });
    for (const id of [
      ...COLD_START_BASE_TOOLS,
      ...COLD_START_DEEP_INQUIRY_AND_BOARD_TOOLS,
      ...COLD_START_RESEARCH_TOOLS,
      ...COLD_START_COUNCIL_TOOLS,
    ]) {
      expect(thoroughOn, `thorough + creationMode=true should include ${id}`).toContain(id);
    }

    // Thorough + creationMode OFF -> NEVER includes council tools
    const thoroughOff = inferColdStartAutoExpandedTools({
      isColdStart: true,
      preset: 'thorough',
      creationMode: false,
      userText: '我想用多模型议会和深度推演聊聊世界观',
    });
    for (const id of [
      ...COLD_START_BASE_TOOLS,
      ...COLD_START_DEEP_INQUIRY_AND_BOARD_TOOLS,
      ...COLD_START_RESEARCH_TOOLS,
    ]) {
      expect(thoroughOff).toContain(id);
    }
    for (const councilTool of COLD_START_COUNCIL_TOOLS) {
      expect(thoroughOff, `creationMode=false must never expand ${councilTool}`).not.toContain(
        councilTool,
      );
    }

    // Lightweight cold-start without explicit inquiry/research keywords -> concise set only
    const lightweightDefault = inferColdStartAutoExpandedTools({
      isColdStart: true,
      preset: 'lightweight',
      creationMode: true,
      userText: '我想直接从雨夜拔刀那一幕写起',
    });
    for (const id of [...COLD_START_BASE_TOOLS, 'asset_cards_update']) {
      expect(lightweightDefault).toContain(id);
    }
    expect(lightweightDefault).not.toContain('deep_inquiry_start');
    expect(lightweightDefault).not.toContain('dispatch_council_member');
    expect(lightweightDefault).not.toContain('dispatch_researcher');

    // Lightweight cold-start WITH explicit inquiry/research request -> honors author request
    const lightweightExplicit = inferColdStartAutoExpandedTools({
      isColdStart: true,
      preset: 'lightweight',
      creationMode: true,
      userText: '帮我查证一下唐代府兵制，并拉个多模型议会推演下冲突',
    });
    expect(lightweightExplicit).toContain('deep_inquiry_start');
    expect(lightweightExplicit).toContain('dispatch_researcher');
    expect(lightweightExplicit).toContain('dispatch_council_member');

    // Mature project normal turn -> empty (zero overhead)
    expect(
      inferColdStartAutoExpandedTools({
        isColdStart: false,
        preset: 'thorough',
        creationMode: true,
        userText: '把第三章结尾的对话改得更克制一点',
      }),
    ).toEqual([]);

    // Mature project explicit inquiry + creationMode=false -> expands inquiry but NEVER council
    const matureExplicitOff = inferColdStartAutoExpandedTools({
      isColdStart: false,
      preset: 'thorough',
      creationMode: false,
      userText: '帮我做一次深度推演看看第二卷势力崩盘逻辑',
    });
    expect(matureExplicitOff).toContain('deep_inquiry_start');
    expect(matureExplicitOff).toContain('card_board_dispatch');
    expect(matureExplicitOff).not.toContain('dispatch_council_member');
    expect(matureExplicitOff).not.toContain('workbench_plan_discussion');
  });

  it('6. mature projects (with outline, scenes, episodes, or written chapters) receive zero cold-start guidance in session state snapshot', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const thoroughPrefs = {
      outline_depth: 'chapter' as const,
      arc_timing: 'upfront' as const,
      world_depth: 'upfront' as const,
      character_depth: 'full' as const,
    };

    const withOutline = makePipelineStage({
      hasInspirationRecorded: true,
      outlinePhaseCount: 2,
      preferences: thoroughPrefs,
    });
    const withScenes = makePipelineStage({
      hasInspirationRecorded: true,
      sceneNodeCount: 3,
      preferences: thoroughPrefs,
    });
    const withEpisodes = makePipelineStage({
      hasInspirationRecorded: true,
      episodeCount: 1,
      preferences: thoroughPrefs,
    });
    const preOutline = makePipelineStage({
      hasInspirationRecorded: true,
      preferences: thoroughPrefs,
    });

    expect(isProjectInColdStartPhase(withOutline)).toBe(false);
    expect(isProjectInColdStartPhase(withScenes)).toBe(false);
    expect(isProjectInColdStartPhase(withEpisodes)).toBe(false);
    expect(isProjectInColdStartPhase(preOutline, { chapterCount: 1 })).toBe(false);
    expect(isProjectInColdStartPhase(preOutline, { chapterCount: 0 })).toBe(true);
    expect(isProjectInColdStartPhase(null)).toBe(false);

    const session = makeSyntheticSession(projectPath, { creationMode: true });
    const matureSnapshot = buildSessionStateSnapshot({
      session,
      pipelineStage: withOutline,
      skillCatalog: catalog,
      chapterCount: 0,
    });
    expect(matureSnapshot).not.toContain('当前开书工作档位引导');

    const writtenChapterSnapshot = buildSessionStateSnapshot({
      session,
      pipelineStage: preOutline,
      skillCatalog: catalog,
      chapterCount: 2,
    });
    expect(writtenChapterSnapshot).not.toContain('当前开书工作档位引导');

    // Early thorough brainstorming with inspiration recorded still coordinates methodology/genre gently
    const earlyThoroughSnapshot = buildSessionStateSnapshot({
      session,
      pipelineStage: preOutline,
      skillCatalog: catalog,
      chapterCount: 0,
      methodologyProposals: [{ name: 'four-causes-method', appliesTo: '整体设计' }],
      methodologyRecommendation: { kind: 'degraded' },
    });
    expect(earlyThoroughSnapshot).toContain('当前开书工作档位引导 · 深谋远虑');
    expect(earlyThoroughSnapshot).toContain('方法论提议信号');
    expect(earlyThoroughSnapshot).toContain('深谋远虑档位协调');
  });

  it('7. end-to-end dialogueStreamRuntime Turn 1 auto-expands cold-start Level-2 tools & injects skill guidance while keeping Level-1 budget < 18 KiB', async () => {
    // Verify Level-1 resident budget remains untouched (< 18 KiB)
    const budgetSid = 'cold-start-budget-check';
    expandedSessionIds.push(budgetSid);
    clearExpandedToolsForSession(budgetSid);
    const baseSurface = buildProgressiveMcpToolSurface(budgetSid, { tools: registry.all() });
    expect(baseSurface.withinBudget).toBe(true);
    expect(baseSurface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);

    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        meta: { name: '深谋远虑测试书' },
        creative_preferences: {
          outline_depth: 'chapter',
          arc_timing: 'upfront',
          world_depth: 'upfront',
          character_depth: 'full',
        },
      }),
      'utf-8',
    );

    let observedCreationOnTools: string[] = [];
    let observedCreationOffTools: string[] = [];

    const makePorts = (capture: (ids: string[]) => void): NativeDialoguePorts => ({
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      runNativeTurn: async (input) => {
        capture(input.tools.map((t: PiNativeToolSpec) => t.id));
        return { status: 'completed', content: '欢迎把所有想法都倒出来聊聊。', committedRounds: 1 };
      },
      runNativeChild: async () => ({ status: 'completed', content: '' }),
      runNativeOneShot: async () => ({ status: 'completed', content: '' }),
      cancelNativeRun: async () => {},
    });

    // Case A: creationMode = true
    const runtimeOn = createWorkflowRuntime({
      nativeDialogue: makePorts((ids) => {
        observedCreationOnTools = ids;
      }),
    });
    const sessionOn = runtimeOn.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
      creationMode: true,
    });
    expandedSessionIds.push(sessionOn.id);

    await runtimeOn.streamMessage({
      sessionId: sessionOn.id,
      content: '我有一堆关于蒸汽朋克学院派战争的零散想法',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });

    expect(observedCreationOnTools).toContain('deep_inquiry_start');
    expect(observedCreationOnTools).toContain('card_board_dispatch');
    expect(observedCreationOnTools).toContain('dispatch_researcher');
    expect(observedCreationOnTools).toContain('workbench_write_draft');
    expect(observedCreationOnTools).toContain('creative_brief_update');
    expect(observedCreationOnTools).toContain('workbench_plan_discussion');
    expect(observedCreationOnTools).toContain('dispatch_council_member');

    const noteOn =
      sessionOn.messages.filter((m) => m.kind === 'session_state_note').at(-1)?.content ?? '';
    expect(noteOn).toContain('当前开书工作档位引导 · 深谋远虑（skill: cold-start-thorough）');
    expect(noteOn).toContain('已开启「创作模式」');

    // Case B: creationMode = false -> council tools remain strictly excluded
    const runtimeOff = createWorkflowRuntime({
      nativeDialogue: makePorts((ids) => {
        observedCreationOffTools = ids;
      }),
    });
    const sessionOff = runtimeOff.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'execution',
      creationMode: false,
    });
    expandedSessionIds.push(sessionOff.id);

    await runtimeOff.streamMessage({
      sessionId: sessionOff.id,
      content: '我想先倒一倒世界观碎片',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });

    expect(observedCreationOffTools).toContain('deep_inquiry_start');
    expect(observedCreationOffTools).toContain('card_board_dispatch');
    expect(observedCreationOffTools).toContain('dispatch_researcher');
    expect(observedCreationOffTools).toContain('workbench_write_draft');
    expect(observedCreationOffTools).not.toContain('workbench_plan_discussion');
    expect(observedCreationOffTools).not.toContain('dispatch_council_member');

    const noteOff =
      sessionOff.messages.filter((m) => m.kind === 'session_state_note').at(-1)?.content ?? '';
    expect(noteOff).toContain('当前开书工作档位引导 · 深谋远虑（skill: cold-start-thorough）');
    expect(noteOff).toContain('当前未开启「创作模式」');
  });

  it('8. Wave 12 proactive deduction & anti-passive-praise contracts hold across all 3 tiers (loaded & fallback), unset, sessionStateNote & systemPrompt', async () => {
    const catalog = await buildSkillCatalog(projectPath);
    const coldStage = makePipelineStage({ coldStart: true });

    // Loaded SKILL.md blocks
    const thoroughLoaded = buildColdStartGuidanceBlock({
      preset: 'thorough',
      pipelineStage: coldStage,
      catalog,
      creationMode: false,
    })!;
    expect(thoroughLoaded).toContain('主动推演式发散共创');
    expect(thoroughLoaded).toContain('主动向前推演 2–4 个沿不同轴分叉的具体方向');
    expect(thoroughLoaded).toContain('严禁只当被动捧哏空抛开放问');
    expect(thoroughLoaded).toContain('自然触及宏观路线/阵营/核心引擎分叉');
    expect(thoroughLoaded).toContain('每轮至多输出 1 个提议块');

    const backboneLoaded = buildColdStartGuidanceBlock({
      preset: 'backbone',
      pipelineStage: coldStage,
      catalog,
      creationMode: false,
    })!;
    expect(backboneLoaded).toContain('严禁空问与问卷审讯');
    expect(backboneLoaded).toContain('2–3 条差异鲜明的第一卷主冲突与卷末高潮路线');

    const lightweightLoaded = buildColdStartGuidanceBlock({
      preset: 'lightweight',
      pipelineStage: coldStage,
      catalog,
      creationMode: false,
    })!;
    expect(lightweightLoaded).toContain('2–3 个画面感截然不同的短开场切口');
    expect(lightweightLoaded).toContain('严禁空泛反问把灵感问凉');
    expect(lightweightLoaded).not.toContain('narrative-depth-architect');
    expect(lightweightLoaded).not.toContain('scene-storycraft-director');

    // Fallback guidance blocks (catalog = null) & unset
    const thoroughFallback = buildColdStartGuidanceBlock({
      preset: 'thorough',
      pipelineStage: coldStage,
      catalog: null,
      creationMode: false,
    })!;
    expect(thoroughFallback).toContain('绝不只当被动捧哏空抛开放问');
    expect(thoroughFallback).toContain('主动向前推演 2–4 个');

    const backboneFallback = buildColdStartGuidanceBlock({
      preset: 'backbone',
      pipelineStage: coldStage,
      catalog: null,
      creationMode: false,
    })!;
    expect(backboneFallback).toContain('绝不空问拍脑袋');
    expect(backboneFallback).toContain('主动推演 2–3 个具体差异化方向');

    const lightweightFallback = buildColdStartGuidanceBlock({
      preset: 'lightweight',
      pipelineStage: coldStage,
      catalog: null,
      creationMode: false,
    })!;
    expect(lightweightFallback).toContain('严禁空泛反问把灵感问凉');
    expect(lightweightFallback).toContain('2–3 个画面感截然不同的短开场切口');

    const unsetBlock = buildColdStartGuidanceBlock({
      preset: 'unset',
      pipelineStage: coldStage,
      catalog,
      creationMode: false,
    })!;
    expect(unsetBlock).toContain('绝不只当被动捧哏空抛开放问');
    expect(unsetBlock).toContain('主动推演 2–3 个具体差异化方向');
    expect(unsetBlock).not.toContain('还没问过');
    expect(unsetBlock).not.toContain('还没有的站');

    // sessionStateNote cold-start + thorough coordination alignment
    const session = makeSyntheticSession(projectPath, { creationMode: false });
    const coldSnapshot = buildSessionStateSnapshot({
      session,
      pipelineStage: makePipelineStage({
        coldStart: true,
        preferences: {
          outline_depth: 'chapter',
          arc_timing: 'upfront',
          world_depth: 'upfront',
          character_depth: 'full',
        },
      }),
      skillCatalog: catalog,
      chapterCount: 0,
      methodologyProposals: [{ name: 'four-causes-method', appliesTo: '整体设计' }],
      methodologyRecommendation: { kind: 'degraded' },
    });
    expect(coldSnapshot).toContain('先接住作者想写什么');
    expect(coldSnapshot).toContain('不要急着让作者做选择');
    expect(coldSnapshot).toContain('主动基于线索推演方向');
    expect(coldSnapshot).toContain('主动推演具体方向');
    expect(coldSnapshot).not.toContain('优先让作者倒完灵感');

    // systemPrompt alignment (preserves cold-start-segment anchor while enforcing proactive deduction)
    const mainConfig = await buildMainRunConfig(session, [], catalog);
    expect(mainConfig.systemPrompt).toContain('不要急着让作者做选择题');
    expect(mainConfig.systemPrompt).toContain('主动向前推演 2–4 个差异化方向');
    expect(mainConfig.systemPrompt).toContain('绝不只当被动捧哏空抛开放问');
  });
});
