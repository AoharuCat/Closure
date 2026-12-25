import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRELOAD_BLOCK_CHAR_QUOTAS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  episodeOutlineSchema,
  sceneNodeSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import { CHARACTER_NAMING_REFERENCE_FILES } from '@closure/shared-contracts/agent-tools';
import {
  EPISODE_PLANNER_ALLOWED_TOOLS,
  STORY_PLANNER_ALLOWED_TOOLS,
  buildNamingStyleGuideForProject,
  buildProjectAutoNamingContext,
  buildStoryPlannerVars,
  extractCharacterAuditSummaries,
  extractCompactNamingReferenceMarkdown,
  resolveCandidateNamingRefPaths,
} from '../src/tool/dispatch-planners';
import { WRITER_READONLY_TOOL_IDS } from '../src/nodes/writer-node';
import { VERIFIER_TOOL_IDS } from '../src/nodes/research-verifier';
import { MULTI_REVIEW_ALLOWED_TOOLS } from '../src/nodes/multi-review-node';
import {
  CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS,
  CHAIN_RESEARCHER_ALLOWED_TOOLS,
} from '../src/tool/chain-consultation-tools';
import { createSession } from '../src/agent/session';
import { closeDb } from '../src/agent/persistence';
import { assertToolAllowed, classifyTool, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import {
  DEFAULT_CLOSURE_PROMPT,
  buildInteractionCapabilitySegment,
} from '../src/runtime/workflow/systemPrompt';
import { buildLeaderHighFrequencyToolMap } from '../src/runtime/workflow/leaderToolMapData';
import { loadSkillFromDir } from '../src/skill/loadSkillFromDir';
import { skillTool } from '../src/tool/skill';
import {
  compileCharacterCraftAnchorsBlock,
  createBriefCompilerNode,
} from '../src/nodes/brief-compiler-node';
import {
  WAVE7_GUIDANCE_MAX_CHARS,
  compileChapterTypedWave7Guidance,
} from '../src/context/preWriteCraftInjection';
import { getBundledSkillRoots, setBundledSkillsRoots } from '../src/skill/catalog';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import type { RunSnapshot } from '../src/contracts/run';
import { rmBestEffort } from './rmBestEffort';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_SKILLS_ROOT = path.resolve(__dirname, '../../client/shell/resources/skills');
const PROMPTS_DIR = path.resolve(__dirname, '../prompts');

const SKILL_READONLY_TRIO = ['skill', 'skill_resource_list', 'skill_resource_read'] as const;

function makeRun(artifacts: Record<string, unknown>, projectPath = '/test'): RunSnapshot {
  return {
    runId: 'run_w8b_naming',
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

describe('Wave 8B Line 2: Plan A subagent readonly skill access, P0-6 namingContext, P1-1 roots, P1-7/P1-8 & P2-2/P2-3', () => {
  const originalBundledRoots = getBundledSkillRoots();
  const tempDirs: string[] = [];

  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
  });

  afterEach(() => {
    setBundledSkillsRoots(originalBundledRoots);
    for (const dir of tempDirs.splice(0)) {
      rmBestEffort(dir);
    }
  });

  describe('Plan A: readonly skill trio on story-planner, episode-planner & draft-writer ONLY', () => {
    it('exposes readonly skill/skill_resource_list/skill_resource_read to story-planner, episode-planner and draft-writer while keeping classifyTool=read', () => {
      for (const id of SKILL_READONLY_TRIO) {
        expect(classifyTool(id), `${id} must stay strictly readonly`).toBe('read');
        expect(registry.get(id), `${id} must be registered in builtin ToolRegistry`).toBeDefined();
        expect(STORY_PLANNER_ALLOWED_TOOLS).toContain(id);
        expect(EPISODE_PLANNER_ALLOWED_TOOLS).toContain(id);
        expect(WRITER_READONLY_TOOL_IDS).toContain(id);
      }

      // Write tools MUST NEVER leak into draft-writer readonly whitelist
      for (const id of WRITER_READONLY_TOOL_IDS) {
        expect(classifyTool(id), `writer tool ${id} must remain read`).toBe('read');
      }

      // Leaf / review / consultation subagents MUST NOT gain skill access
      for (const id of SKILL_READONLY_TRIO) {
        expect(VERIFIER_TOOL_IDS).not.toContain(id);
        expect(MULTI_REVIEW_ALLOWED_TOOLS).not.toContain(id);
        expect(CHAIN_RESEARCHER_ALLOWED_TOOLS).not.toContain(id);
        expect(CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS).not.toContain(id);
      }
    });

    it('chapterCheckpointsAndOperations review-judge & director slots never inherit skill trio from WRITER_READONLY_TOOL_IDS', async () => {
      const { createChapterCheckpointsAndOperations } = await import(
        '../src/runtime/workflow/chapterCheckpointsAndOperations'
      );
      const ops = createChapterCheckpointsAndOperations(
        {
          projectToolSpecForNative: (tool: { id: string; description: string }) => ({
            id: tool.id,
            description: tool.description,
            parametersJson: { type: 'object', properties: {} },
          }),
        } as never,
        { requireNativeDialogue: () => ({}) } as never,
      );
      const candidates = ops.methods.captureChapterRoleToolCandidates('execution', 'ordinary');
      const writerIds = new Set(candidates['writer-draft'].map((t) => t.id));
      const reviewJudgeIds = new Set(candidates['review-judge'].map((t) => t.id));
      const directorIds = new Set(candidates.director.map((t) => t.id));

      for (const id of SKILL_READONLY_TRIO) {
        expect(writerIds.has(id), `writer-draft should mount ${id}`).toBe(true);
        expect(reviewJudgeIds.has(id), `review-judge must NOT mount ${id}`).toBe(false);
        expect(directorIds.has(id), `director must NOT mount ${id}`).toBe(false);
      }
    });

    it('story-planner, episode-planner & draft-writer YAML prompts carry concise proactive skill instructions and anti-false-trigger red lines', () => {
      for (const filename of [
        'story-planner-agent.yaml',
        'episode-planner-agent.yaml',
        'draft-writer-agent.yaml',
      ] as const) {
        const content = readFileSync(path.join(PROMPTS_DIR, filename), 'utf8');
        expect(content, `${filename} must mention character-naming`).toContain('character-naming');
        expect(content, `${filename} must mention character-craft-architect`).toContain(
          'character-craft-architect',
        );
        expect(content, `${filename} must mention narrative-depth-architect`).toContain(
          'narrative-depth-architect',
        );
        expect(content, `${filename} must mention scene-storycraft-director`).toContain(
          'scene-storycraft-director',
        );
        expect(content, `${filename} must instruct skill_resource_read`).toContain(
          'skill_resource_read',
        );
        expect(content, `${filename} must warn against light-genre overtrigger`).toContain(
          '轻松日常',
        );
        expect(content, `${filename} must forbid methodology / cold-start skills`).toContain(
          'cold-start-*',
        );
      }

      const draftWriterLines = readFileSync(
        path.join(PROMPTS_DIR, 'draft-writer-agent.yaml'),
        'utf8',
      ).split(/\r?\n/);
      expect(draftWriterLines.length).toBeLessThanOrEqual(65);
    });
  });

  describe('P0-6: brief-compiler-node dedicated preloadedSections.namingContext prevents 1200-char canonAndTerms truncation', () => {
    it('preserves full existingCastNamesDigest (with aliases/deprecatedNames) & genre namingStyleGuide even when canonAndTerms is saturated to 1200 chars', async () => {
      const node = createBriefCompilerNode();
      const episodes = [episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' })];
      const sceneGraph: SceneGraph = {
        nodes: [
          sceneNodeSchema.parse({
            id: 's1',
            episodeId: 'ep1',
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
          }),
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 0,
        updatedBy: 'agent',
      };

      // Force canonAndTerms to be packed full via rich writing rules/canon + playbook doctrine
      const hugeCanonText = '正典设定条文：'.repeat(320);
      const res = await node.run({
        run: makeRun({
          chapter_brief_input: { episodeId: 'ep1', brief: { goal: '黑雾码头暗线交锋' } },
          scene_graph: sceneGraph,
          episode_outlines: episodes,
          creative_brief: {
            genre_tags: ['仙侠', '家族修仙'],
            rawRequirement: '大明宗族修仙权谋与古史长卷',
          },
          world_setting: {
            world_constitution: hugeCanonText,
          },
          asset_cards: [
            {
              id: 'c1',
              type: 'character',
              name: '顾长河',
              basics: { aliases: ['渡舟人'] },
              namingProfile: { deprecatedNames: ['顾阿河'] },
            },
            { id: 'c2', type: 'character', name: '顾听雪' },
            { id: 'c3', type: 'character', name: '温见微' },
            { id: 'c-adult', type: 'character', name: '隐藏成人角色甲', adultOnly: true },
          ],
          canon_entries: [{ title: '宗门铁律', content: hugeCanonText }],
        }),
        requirement: '',
      });

      const brief = res.artifact as {
        error?: boolean;
        preloadedSections?: { canonAndTerms?: string; namingContext?: string };
      };
      expect(brief.error).toBeUndefined();
      const namingContext = brief.preloadedSections?.namingContext ?? '';
      expect(namingContext.length).toBeGreaterThan(80);
      expect(namingContext.length).toBeLessThanOrEqual(PRELOAD_BLOCK_CHAR_QUOTAS.namingContext);
      expect(namingContext).toContain('顾长河(别:渡舟人;弃:顾阿河)');
      expect(namingContext).toContain('顾听雪');
      expect(namingContext).toContain('温见微');
      expect(namingContext).toContain('「顾」(2人)');
      expect(namingContext).toContain('classical-cn-and-global-etymology.md');
      // All-ages isolation still holds strictly
      expect(namingContext).not.toContain('隐藏成人角色甲');
    });
  });

  describe('P1-1: resolveCandidateNamingRefPaths prioritizes project (.closure/.orison), external & getBundledSkillRoots()', () => {
    it('places project/.closure, project/.orison, externalSkillRoots and getBundledSkillRoots() ahead of relative fallbacks and loads from injected bundled root', () => {
      const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w8b-skill-roots-'));
      tempDirs.push(tmpRoot);
      const projDir = path.join(tmpRoot, 'proj');
      const extDir = path.join(tmpRoot, 'ext-skills');
      const bundledDir = path.join(tmpRoot, 'bundled-skills');
      const refDir = path.join(bundledDir, 'character-naming', 'references');
      mkdirSync(refDir, { recursive: true });
      writeFileSync(
        path.join(refDir, 'tactical-dual-track-and-surnames.md'),
        '# 战术双轨测试表\n\n## 速查摘要\n- 干员采用公开代号与本名双轨制，避免全员同一后缀。\n',
        'utf8',
      );

      setBundledSkillsRoots([bundledDir]);

      const candidates = resolveCandidateNamingRefPaths('tactical-dual-track-and-surnames.md', {
        projectPath: projDir,
        externalSkillRoots: [extDir],
      });

      const closureIdx = candidates.findIndex((p) =>
        p.startsWith(path.join(projDir, '.closure', 'skills')),
      );
      const orisonIdx = candidates.findIndex((p) =>
        p.startsWith(path.join(projDir, '.orison', 'skills')),
      );
      const extIdx = candidates.findIndex((p) => p.startsWith(extDir));
      const bundledIdx = candidates.findIndex((p) => p.startsWith(bundledDir));
      expect(closureIdx).toBe(0);
      expect(orisonIdx).toBe(1);
      expect(extIdx).toBe(2);
      expect(bundledIdx).toBeGreaterThan(extIdx);

      const guide = buildNamingStyleGuideForProject({
        genreTags: ['废土', '军事', '干员'],
        projectPath: projDir,
        externalSkillRoots: [extDir],
      });
      expect(guide.usedFallback).toBe(false);
      expect(guide.guideText).toContain('战术双轨测试表');
      expect(guide.guideText).toContain('公开代号与本名双轨制');
    });
  });

  describe('P1-7 & P1-8: alias/deprecatedNames cast digest & hybrid-genre 65%/35% merged naming guide', () => {
    it('extractCharacterAuditSummaries & buildStoryPlannerVars include aliases and deprecatedNames while filtering hidden adult cards', () => {
      const cards = [
        {
          id: 'c1',
          type: 'character',
          name: '裴渡川',
          basics: { aliases: ['渡船客'] },
          namingProfile: { deprecatedNames: ['裴阿渡'] },
        },
        {
          id: 'c-adult',
          type: 'character',
          name: '隐秘魅影',
          adultOnly: true,
          basics: { aliases: ['禁名别名'] },
          namingProfile: { deprecatedNames: ['禁名旧称'] },
        },
      ];

      const publicSummaries = extractCharacterAuditSummaries(cards, { allowAdult: false });
      expect(publicSummaries).toHaveLength(1);
      expect(publicSummaries[0].aliases).toEqual(['渡船客']);
      expect(publicSummaries[0].deprecatedNames).toEqual(['裴阿渡']);

      const vars = buildStoryPlannerVars('规划第一卷', {
        creative_brief: {
          bookDistributionProfile: 'public_serialized',
          genre_tags: ['黑深残', '领主', '魔法'],
        },
        asset_cards: cards,
      });
      expect(vars.existingCastNamesDigest).toContain('裴渡川(别:渡船客;弃:裴阿渡)');
      expect(vars.existingCastNamesDigest).not.toContain('隐秘魅影');
      expect(vars.existingCastNamesDigest).not.toContain('禁名别名');
      expect(vars.existingCastNamesDigest).not.toContain('禁名旧称');
    });

    it('merges primary (65%) + secondary (35%) reference summaries for hybrid genres instead of dropping selected[1]', () => {
      setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);

      const hybrid = buildNamingStyleGuideForProject({
        genreTags: ['赛博', '末世'],
        overviewText: '义体机甲觉醒与废土军事佣兵小队',
        maxChars: 560,
      });
      expect(hybrid.usedFallback).toBe(false);
      expect(hybrid.referenceFiles).toHaveLength(2);
      expect(hybrid.guideText).toContain(hybrid.referenceFiles[0]);
      expect(hybrid.guideText).toContain(hybrid.referenceFiles[1]);
      expect(hybrid.guideText.length).toBeLessThanOrEqual(560);

      const autoCtx = buildProjectAutoNamingContext({
        genreTags: ['蒸汽朋克', '克系', '领主', '魔法'],
        overviewText: '蒸汽机械城邦、克苏鲁异能与领主魔法基建',
        maxGuideChars: 560,
      });
      expect(autoCtx.usedFallback).toBe(false);
      expect(autoCtx.referenceFiles?.length).toBe(2);
      expect(autoCtx.namingStyleGuide).toContain(autoCtx.referenceFiles![0]);
      expect(autoCtx.namingStyleGuide).toContain(autoCtx.referenceFiles![1]);
    });
  });

  describe('P2-2 & P2-3: multi-signal micro-craft preservation & table-only markdown reference extraction', () => {
    it('P2-2: preserves dialogue_ensemble & anti-fourfold-climax guidance under all-5 simultaneous signals within WAVE7_GUIDANCE_MAX_CHARS', () => {
      const allFive = compileChapterTypedWave7Guidance({
        targetOrdinal: 0,
        unitPhase: 'climax',
        hasClimaxPlan: true,
        presentCharacterCount: 5,
        dialogueRatioTier: 'dialogue_driven',
        manipulationDirectiveCount: 2,
        hasCustomSystemTables: true,
        sceneCount: 3,
      });
      expect(allFive).not.toBeNull();
      expect(allFive!.charLength).toBeLessThanOrEqual(WAVE7_GUIDANCE_MAX_CHARS);
      expect(allFive!.text).toContain('冲突带设定');
      expect(allFive!.text).toContain('微物/称谓变化');
      expect(allFive!.text).toContain('禁四选全满');
      expect(allFive!.text).not.toContain('叠满四重结算');
      expect(allFive!.text).toContain('甲提乙附');
    });

    it('P2-3: extractCompactNamingReferenceMarkdown extracts both bullet summaries and table-only summaries, and covers all 6 real bundled reference files', () => {
      const tableOnlyMd = [
        '# 表格速查范式',
        '',
        '## 速查摘要',
        '| 维度 | 核心规则 |',
        '| --- | --- |',
        '| 词根锁定 | 同一阵营锁定拉丁与斯拉夫双语源 |',
        '| 呼唤节拍 | 高频称呼控制在两到三音节 |',
        '',
      ].join('\n');

      const extracted = extractCompactNamingReferenceMarkdown(tableOnlyMd, 'table-only.md', 420);
      expect(extracted).toContain('表格速查范式');
      expect(extracted).toContain('词根锁定：同一阵营锁定拉丁与斯拉夫双语源');
      expect(extracted).toContain('呼唤节拍：高频称呼控制在两到三音节');
      expect(extracted).not.toContain('内置精简兜底');

      // Every single bundled character-naming reference file must extract real domain content without falling back
      for (const refFile of CHARACTER_NAMING_REFERENCE_FILES) {
        const raw = readFileSync(
          path.join(BUNDLED_SKILLS_ROOT, 'character-naming', 'references', refFile),
          'utf8',
        );
        const out = extractCompactNamingReferenceMarkdown(raw, refFile, 560);
        expect(out, `${refFile} must include filename header`).toContain(refFile);
        expect(out, `${refFile} must not silently degrade to fallback summary`).not.toContain(
          '内置精简兜底',
        );
        expect(out.length).toBeLessThanOrEqual(560);
      }
    });
  });

  describe('Wave 9: character-craft-architect overlay, child non-narrowing & Plan B character fields in brief-compiler-node', () => {
    it('frontline prompts (DEFAULT_CLOSURE_PROMPT, buildInteractionCapabilitySegment, roleToolGuides) expose character-craft-architect triggers and red lines', () => {
      const capability = buildInteractionCapabilitySegment(
        {
          id: 'w9-cap-test',
          projectPath: '/test',
          status: 'idle',
          permissionMode: 'execution',
          behaviorMode: 'normal',
          creationMode: false,
          messages: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        true,
      );
      const toolMap = buildLeaderHighFrequencyToolMap();
      for (const surface of [DEFAULT_CLOSURE_PROMPT, capability, toolMap]) {
        expect(surface).toContain('character-craft-architect');
      }
      expect(DEFAULT_CLOSURE_PROMPT).toContain('S/A 3-layer persona & mirrors');
      expect(DEFAULT_CLOSURE_PROMPT).toContain('NEVER force onto cozy/slice-of-life');
      expect(capability).toContain('作者偏好直觉/轻松日常');
      expect(toolMap).toContain('轻松日常');
    });

    it('character-craft-architect loads legally under story-planner / episode-planner / draft-writer (sessionRole=child) without narrowing pre-authorized tools', async () => {
      setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
      const loaded = await loadSkillFromDir(
        path.join(BUNDLED_SKILLS_ROOT, 'character-craft-architect'),
        'bundled',
      );
      expect(loaded.kind).toBe('loaded');
      if (loaded.kind !== 'loaded') return;

      const tmpProj = mkdtempSync(path.join(os.tmpdir(), 'closure-w9-child-skill-'));
      tempDirs.push(tmpProj);
      const childSession = createSession({
        projectPath: tmpProj,
        agentName: 'story-planner',
        sessionRole: 'child',
      });

      // Child session without questionChannel can legally load non-methodology overlay `character-craft-architect`
      const loadRes = await skillTool.execute(
        { name: 'character-craft-architect' },
        {
          sessionId: childSession.id,
          projectPath: tmpProj,
          abort: new AbortController().signal,
          skillExecutor: {
            loadSkill: async (_sid, name) =>
              name === 'character-craft-architect' ? loaded.skill : undefined,
          },
          spawnDepth: 1,
        },
      );
      closeDb(tmpProj);
      expect(loadRes.metadata?.ok).not.toBe(false);
      expect(loadRes.metadata?.activeSkill).toMatchObject({ name: 'character-craft-architect' });
      expect(loadRes.output).toContain('character-craft-architect');

      // Subagent pre-authorized tools MUST NOT be narrowed away by overlay allowed-tools
      const allTools = registry.all();
      const childProfiles: ReadonlyArray<{
        label: string;
        workflowId: string;
        allowedIds: readonly string[];
        mustKeep: readonly string[];
        mode: 'execution' | 'readonly';
      }> = [
        {
          label: 'story-planner',
          workflowId: 'story-planner',
          allowedIds: STORY_PLANNER_ALLOWED_TOOLS,
          mustKeep: ['outline_update', 'scene_graph_update', 'skill', 'skill_resource_read'],
          mode: 'execution',
        },
        {
          label: 'episode-planner',
          workflowId: 'episode-planner',
          allowedIds: EPISODE_PLANNER_ALLOWED_TOOLS,
          mustKeep: ['episode_outlines_update', 'skill', 'skill_resource_read'],
          mode: 'execution',
        },
        {
          label: 'draft-writer',
          workflowId: 'chapter-chain-writer',
          allowedIds: [
            ...WRITER_READONLY_TOOL_IDS,
            'request_deep_research',
            'consult_plot_council',
          ],
          mustKeep: [
            'request_deep_research',
            'consult_plot_council',
            'skill',
            'skill_resource_read',
          ],
          mode: 'readonly',
        },
      ];

      for (const profile of childProfiles) {
        const subset = allTools.filter((t) => profile.allowedIds.includes(t.id));
        const filteredIds = new Set(
          filterToolsForPolicy({
            tools: subset,
            sessionMode: profile.mode,
            activeSkillName: loaded.skill.name,
            activeSkillAllowedTools: loaded.skill.allowedTools,
            activeSkillPermission: loaded.skill.permission,
            activeSkillKind: loaded.skill.kind,
            sessionRole: 'child',
            workflowId: profile.workflowId,
          }).map((t) => t.id),
        );
        for (const toolId of profile.mustKeep) {
          expect(
            filteredIds.has(toolId),
            `${profile.label} must retain ${toolId} under character-craft-architect`,
          ).toBe(true);
          expect(() =>
            assertToolAllowed({
              toolName: toolId,
              sessionMode: profile.mode,
              activeSkillAllowedTools: loaded.skill.allowedTools,
              activeSkillPermission: loaded.skill.permission,
              activeSkillKind: loaded.skill.kind,
              sessionRole: 'child',
              workflowId: profile.workflowId,
            }),
          ).not.toThrow();
        }
      }
    });

    it('brief-compiler-node compactly exposes socialMask, ironicProp & idleActions within quota, emits nothing when empty, and isolates adultOnly cards', async () => {
      const node = createBriefCompilerNode();
      const episodes = [episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '雾港初会' })];
      const sceneGraph: SceneGraph = {
        nodes: [
          sceneNodeSchema.parse({
            id: 's1',
            episodeId: 'ep1',
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
            assetRefs: ['c-lead', 'c-adult'],
          }),
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 0,
        updatedBy: 'agent',
      };

      // 1) Empty / absent Plan B fields -> zero output (no craft anchor header)
      const resEmpty = await node.run({
        run: makeRun({
          chapter_brief_input: { episodeId: 'ep1', brief: { goal: '码头接头' } },
          scene_graph: sceneGraph,
          episode_outlines: episodes,
          asset_cards: [{ id: 'c-lead', type: 'character', name: '沈怀舟', characterTier: 'S' }],
        }),
        requirement: '',
      });
      const briefEmpty = resEmpty.artifact as { preloadedSections?: { episodeAnchors?: string } };
      expect(briefEmpty.preloadedSections?.episodeAnchors ?? '').not.toContain(
        '【人物假面/私物/待机微动作】',
      );
      expect(
        compileCharacterCraftAnchorsBlock({
          assetCards: [{ id: 'c-lead', type: 'character', name: '沈怀舟' } as never],
        }),
      ).toBeUndefined();

      // 2) Populated Plan B fields -> compactly exposed within episodeAnchors quota; adultOnly card stays excluded
      const resPopulated = await node.run({
        run: makeRun({
          chapter_brief_input: { episodeId: 'ep1', brief: { goal: '雾港谈判试探' } },
          scene_graph: sceneGraph,
          episode_outlines: episodes,
          asset_cards: [
            {
              id: 'c-lead',
              type: 'character',
              name: '沈怀舟',
              characterTier: 'S',
              personality: {
                surface: '漫不经心的港务税官',
                socialMask: '语调越温和越拿账本逼死对手的冷硬操盘手',
              },
              appearance: {
                ironicProp: '磕掉漆的旧铁皮方糖盒',
                idleActions: {
                  relaxed: '往冷红茶里连丢三块方糖',
                  tenseOrLying: '藏在身后的左手死攥冰冷铜筹码',
                  combatResolve: '咔哒合上停摆怀表的铜盖',
                },
              },
            },
            {
              id: 'c-adult',
              type: 'character',
              name: '隐秘魅魔',
              adultOnly: true,
              personality: { socialMask: '不应泄漏的成人假面' },
              appearance: { ironicProp: '不应泄漏的成人私物' },
            },
          ],
        }),
        requirement: '',
      });
      const briefPopulated = resPopulated.artifact as {
        error?: boolean;
        preloadedSections?: { episodeAnchors?: string };
      };
      expect(briefPopulated.error).toBeUndefined();
      const contractMd = (resPopulated.run?.artifacts?.['scene_execution_contract_markdown'] ??
        '') as string;
      const populatedRun = makeRun({
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: '雾港谈判试探' } },
        scene_graph: sceneGraph,
        episode_outlines: episodes,
        asset_cards: [
          {
            id: 'c-lead',
            type: 'character',
            name: '沈怀舟',
            characterTier: 'S',
            personality: {
              surface: '漫不经心的港务税官',
              socialMask: '语调越温和越拿账本逼死对手的冷硬操盘手',
            },
            appearance: {
              ironicProp: '磕掉漆的旧铁皮方糖盒',
              idleActions: {
                relaxed: '往冷红茶里连丢三块方糖',
                tenseOrLying: '藏在身后的左手死攥冰冷铜筹码',
                combatResolve: '咔哒合上停摆怀表的铜盖',
              },
            },
          },
          {
            id: 'c-adult',
            type: 'character',
            name: '隐秘魅魔',
            adultOnly: true,
            personality: { socialMask: '不应泄漏的成人假面' },
            appearance: { ironicProp: '不应泄漏的成人私物' },
          },
        ],
      });
      await node.run({ run: populatedRun, requirement: '' });
      const activeContract = String(
        populatedRun.artifacts['scene_execution_contract_markdown'] ?? contractMd,
      );
      const anchors = briefPopulated.preloadedSections?.episodeAnchors ?? '';
      expect(anchors.length).toBeLessThanOrEqual(PRELOAD_BLOCK_CHAR_QUOTAS.episodeAnchors);
      // Contract mode skips duplicate episodeAnchors block and delivers full micro-bible via scene_execution_contract_markdown
      expect(anchors).not.toContain('【人物假面/私物/待机微动作】');
      expect(activeContract).toContain('沈怀舟');
      expect(activeContract).toContain('语调越温和越拿账本逼死对手的冷硬操盘手');
      expect(activeContract).toContain('磕掉漆的旧铁皮方糖盒');
      expect(activeContract).toContain('往冷红茶里连丢三块方糖');
      expect(activeContract).toContain('藏在身后的左手死攥冰冷铜筹码');
      expect(activeContract).toContain('咔哒合上停摆怀表的铜盖');
      expect(activeContract).not.toContain('不应泄漏的成人假面');
      expect(activeContract).not.toContain('不应泄漏的成人私物');

      // 3) No-contract / cold-start fallback -> episodeAnchors still exposes the compact anchors block
      const fallbackBlock = compileCharacterCraftAnchorsBlock({
        assetCards: [
          {
            id: 'c-lead',
            type: 'character',
            name: '沈怀舟',
            characterTier: 'S',
            personality: { socialMask: '语调越温和越拿账本逼死对手的冷硬操盘手' },
            appearance: { ironicProp: '磕掉漆的旧铁皮方糖盒' },
          } as never,
        ],
      });
      expect(fallbackBlock).toContain('【人物假面/私物/待机微动作】');
      expect(fallbackBlock).toContain('沈怀舟');
      expect(fallbackBlock).toContain('磕掉漆的旧铁皮方糖盒');
    });
  });
});

describe('Wave 9 runtime E2E: character-craft-architect lossless overlay on active methodology', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-w9-char-craft-proj-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'closure-w9-char-craft-home-'));
    vi.doMock('node:os', async () => {
      const actual = await vi.importActual<typeof import('node:os')>('node:os');
      return {
        ...actual,
        default: { ...actual.default, homedir: () => homePath },
        homedir: () => homePath,
      };
    });
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('character-architect active (Q&A=1) -> overlay character-craft-architect -> skill_resource_read -> auto-restores character-architect & Q&A=1', async () => {
    const catalog = await import('../src/skill/catalog');
    catalog.setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    const { registerBuiltinTools: reg } = await import('../src/tool/builtin');
    const { registry: regSingleton } = await import('../src/tool/registry');
    const activeSkillMod = await import('../src/runtime/activeSkillState');
    const disciplineMod = await import('../src/runtime/methodologyDiscipline');
    regSingleton.__clearForTest();
    reg();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');

    const seenToolsPerCall: string[][] = [];
    let phase = 'turn1-load-base';
    const generate = vi.fn(
      async (
        _messages: unknown,
        _system: unknown,
        tools: Array<{ id: string }>,
        _abort?: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck' || opts?.taskType === 'methodology-judge') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        seenToolsPerCall.push(tools.map((t) => t.id));
        if (phase === 'turn1-load-base') {
          phase = 'turn1-done';
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'w9-base',
                name: 'skill',
                arguments: JSON.stringify({ name: 'character-architect' }),
              },
            ],
          };
        }
        if (phase === 'turn1-done') {
          return { content: 'character-architect 已启动。', finishReason: 'stop' as const };
        }
        if (phase === 'turn2-load-overlay') {
          phase = 'turn2-read-ref';
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'w9-overlay',
                name: 'skill',
                arguments: JSON.stringify({ name: 'character-craft-architect' }),
              },
            ],
          };
        }
        if (phase === 'turn2-read-ref') {
          phase = 'turn2-done';
          return {
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'w9-read-ref',
                name: 'skill_resource_read',
                arguments: JSON.stringify({
                  skill: 'character-craft-architect',
                  path: 'references/visual-prose-and-idles.md',
                }),
              },
            ],
          };
        }
        return { content: '已完成角色魂骨与三锚点白描单轮叠加。', finishReason: 'stop' as const };
      },
    );

    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'execution' });

    await runtime.sendMessage({
      sessionId: session.id,
      content: '先启动角色架构师搭班底',
      abortSignal: new AbortController().signal,
    });
    session.messages.push(
      {
        id: 'asst-w9-q1',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'ask-w9-1',
            name: 'ask_author',
            arguments: JSON.stringify({ question: '主角定位？' }),
          },
        ],
        createdAt: Date.now(),
      },
      {
        id: 'tool-w9-q1',
        role: 'tool',
        content: '作者回答：雾港冷硬查账员',
        toolResults: [
          {
            toolCallId: 'ask-w9-1',
            toolName: 'ask_author',
            output: '作者回答：雾港冷硬查账员',
            metadata: { authorAnswer: { kind: 'write', text: '雾港冷硬查账员' } },
          },
        ],
        createdAt: Date.now(),
      },
    );

    phase = 'turn2-load-overlay';
    const turn2Start = seenToolsPerCall.length;
    await runtime.sendMessage({
      sessionId: session.id,
      content: '帮这位 S 级主角做 150 字三锚点白描和三态待机微动作',
      abortSignal: new AbortController().signal,
    });

    const overlayTools = new Set(seenToolsPerCall[turn2Start + 1] ?? []);
    expect(overlayTools.has('asset_cards_update')).toBe(true);
    expect(overlayTools.has('growth_curve_update')).toBe(true);
    expect(overlayTools.has('relationship_graph_update')).toBe(true);
    expect(overlayTools.has('skill_resource_read')).toBe(true);
    // Wave 11 BLOCKER-1: overlay stacked on an active underlying methodology preserves end_methodology.
    expect(overlayTools.has('end_methodology')).toBe(true);
    for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
      expect(overlayTools.has(facadeId), `overlay must preserve ${facadeId}`).toBe(true);
    }

    const refResult = session.messages
      .filter((m) => m.role === 'tool')
      .flatMap((m) => m.toolResults ?? [])
      .find((tr) => tr.toolCallId === 'w9-read-ref');
    expect(refResult?.output).toContain('150 字三锚点白描');

    expect(activeSkillMod.readLatestActiveSkillMetadata(session.messages)).toMatchObject({
      name: 'character-architect',
      kind: 'methodology',
    });
    expect(disciplineMod.readLatestMethodologyActivation(session.messages)).toEqual({
      status: 'active-methodology',
      skillName: 'character-architect',
    });
    expect(disciplineMod.countAnsweredAskAuthors(session.messages)).toBe(1);
  });
});
