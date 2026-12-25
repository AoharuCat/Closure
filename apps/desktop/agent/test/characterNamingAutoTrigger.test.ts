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
import { DEFAULT_CLOSURE_PROMPT, buildMainRunConfig } from '../src/runtime/workflow/systemPrompt';
import { buildLeaderHighFrequencyToolMap } from '../src/runtime/workflow/leaderToolMapData';
import {
  RESIDENT_LEVEL1_TOOL_IDS,
  buildProgressiveMcpToolSurface,
  clearExpandedToolsForSession,
  listDeferredDomainCatalog,
} from '../src/tool/progressiveDisclosure';
import {
  FALLBACK_NAMING_RULES_SUMMARY,
  buildEpisodePlannerVars,
  buildNamingStyleGuideForProject,
  buildProjectAutoNamingContext,
  buildStoryPlannerVars,
  dispatchEpisodePlannerTool,
  dispatchStoryPlannerTool,
  extractCharacterAuditSummaries,
} from '../src/tool/dispatch-planners';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import type { RunSnapshot } from '../src/contracts/run';
import type { SessionState } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_SKILLS_ROOT = path.resolve(__dirname, '../../client/shell/resources/skills');
const PROMPTS_DIR = path.resolve(__dirname, '../prompts');

function makeSession(projectPath: string, overrides?: Partial<SessionState>): SessionState {
  return {
    id: 'naming-trigger-test-session',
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

function makeRun(artifacts: Record<string, unknown>, projectPath = '/test'): RunSnapshot {
  return {
    runId: 'run_naming_brief',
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

describe('Wave 7 character-naming autonomous trigger, dual-layer overlay & background naming pipeline', () => {
  describe('1. Single-turn overlay on top of active character-architect methodology (runtime E2E)', () => {
    let projectPath = '';
    let homePath = '';

    beforeEach(() => {
      projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-char-naming-proj-'));
      homePath = mkdtempSync(path.join(os.tmpdir(), 'closure-char-naming-home-'));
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

    it('character-architect active (Q&A=1) -> overlay character-naming -> skill_resource_read -> auto-restores character-architect with original Q&A count intact', async () => {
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
      let phase = 'turn1-load-arch';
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

          if (phase === 'turn1-load-arch') {
            phase = 'turn1-done';
            return {
              content: '',
              finishReason: 'tool-use' as const,
              toolCalls: [
                {
                  id: 'call-load-arch',
                  name: 'skill',
                  arguments: JSON.stringify({ name: 'character-architect' }),
                },
              ],
            };
          }
          if (phase === 'turn1-done') {
            return { content: 'character-architect 方法论已启动。', finishReason: 'stop' as const };
          }
          if (phase === 'turn2-load-naming') {
            phase = 'turn2-read-ref';
            return {
              content: '',
              finishReason: 'tool-use' as const,
              toolCalls: [
                {
                  id: 'call-load-naming',
                  name: 'skill',
                  arguments: JSON.stringify({ name: 'character-naming' }),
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
                  id: 'call-read-ref',
                  name: 'skill_resource_read',
                  arguments: JSON.stringify({
                    skill: 'character-naming',
                    path: 'references/cultural-prism-and-closed-sets.md',
                  }),
                },
              ],
            };
          }
          if (phase === 'turn2-done') {
            return {
              content: '已按文化棱镜范式给出 3 组命名候选。',
              finishReason: 'stop' as const,
            };
          }
          return { content: '继续人物架构深挖。', finishReason: 'stop' as const };
        },
      );

      const runtime = createWorkflowRuntime({ generate });
      const session = runtime.createSession({
        agentName: 'writer',
        projectPath,
        mode: 'execution',
      });

      // Turn 1: activate character-architect (methodology) and seed 1 answered ask_author Q&A.
      await runtime.sendMessage({
        sessionId: session.id,
        content: '帮我扩编第一卷的 S 级核心对手角色',
        abortSignal: new AbortController().signal,
      });
      session.messages.push(
        {
          id: 'asst-arch-q1',
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'ask-arch-1',
              name: 'ask_author',
              arguments: JSON.stringify({ question: '阵营立场？' }),
            },
          ],
          createdAt: Date.now(),
        },
        {
          id: 'tool-arch-q1',
          role: 'tool',
          content: '作者回答：北境独立商盟首席',
          toolResults: [
            {
              toolCallId: 'ask-arch-1',
              toolName: 'ask_author',
              output: '作者回答：北境独立商盟首席',
              metadata: { authorAnswer: { kind: 'write', text: '北境独立商盟首席' } },
            },
          ],
          createdAt: Date.now(),
        },
      );

      expect(activeSkillMod.readLatestActiveSkillMetadata(session.messages)).toMatchObject({
        name: 'character-architect',
        kind: 'methodology',
      });
      expect(disciplineMod.countAnsweredAskAuthors(session.messages)).toBe(1);

      // Turn 2: proactively overlay character-naming -> call skill_resource_read -> end turn cleanly.
      phase = 'turn2-load-naming';
      const turn2Start = seenToolsPerCall.length;
      await runtime.sendMessage({
        sessionId: session.id,
        content: '这个 S 级商盟首席还没定名字，按西幻跨文明风格定名',
        abortSignal: new AbortController().signal,
      });

      // Mid-turn while character-naming overlay is active:
      // skill_resource_read / skill_resource_list / end_methodology / asset_cards_update / safe_entity_rename + all 6 facades visible!
      const overlayStepTools = new Set(seenToolsPerCall[turn2Start + 1] ?? []);
      expect(overlayStepTools.has('skill_resource_read')).toBe(true);
      expect(overlayStepTools.has('skill_resource_list')).toBe(true);
      expect(overlayStepTools.has('end_methodology')).toBe(true);
      expect(overlayStepTools.has('asset_cards_update')).toBe(true);
      expect(overlayStepTools.has('safe_entity_rename')).toBe(true);
      for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
        expect(overlayStepTools.has(facadeId), `overlay must preserve ${facadeId}`).toBe(true);
      }

      // Verify skill_resource_read actually loaded the bundled reference content.
      const readRefResult = session.messages
        .filter((m) => m.role === 'tool')
        .flatMap((m) => m.toolResults ?? [])
        .find((tr) => tr.toolCallId === 'call-read-ref');
      expect(readRefResult?.output).toContain('文化棱镜');
      expect(readRefResult?.output).toContain('封闭序列集');

      // After Turn 2 completes: character-naming auto-clears and character-architect is AUTOMATICALLY restored
      // WITH its original Q&A count (1) preserved!
      expect(activeSkillMod.readLatestActiveSkillMetadata(session.messages)).toMatchObject({
        name: 'character-architect',
        kind: 'methodology',
      });
      expect(disciplineMod.readLatestMethodologyActivation(session.messages)).toEqual({
        status: 'active-methodology',
        skillName: 'character-architect',
      });
      expect(disciplineMod.countAnsweredAskAuthors(session.messages)).toBe(1);

      // Turn 3 starts with character-architect tools still active (e.g. relationship_graph_update).
      phase = 'turn3-continue';
      const turn3Start = seenToolsPerCall.length;
      await runtime.sendMessage({
        sessionId: session.id,
        content: '名字拍板了，继续细化他与主角的关系弧',
        abortSignal: new AbortController().signal,
      });
      const turn3Tools = new Set(seenToolsPerCall[turn3Start] ?? []);
      expect(turn3Tools.has('asset_cards_update')).toBe(true);
      expect(turn3Tools.has('relationship_graph_update')).toBe(true);
      expect(turn3Tools.has('end_methodology')).toBe(true);
    });
  });

  describe('2. Frontline Leader prompt rules, tool guide & progressive disclosure aliases', () => {
    const tempDirs: string[] = [];

    beforeEach(() => {
      registry.__clearForTest();
      registerBuiltinTools();
      clearExpandedToolsForSession();
    });

    afterEach(() => {
      clearExpandedToolsForSession();
      for (const dir of tempDirs.splice(0)) {
        rmBestEffort(dir);
      }
    });

    it('DEFAULT_CLOSURE_PROMPT, buildMainRunConfig and roleToolGuides encode autonomous S/A/B character-naming trigger & anti-false-trigger red lines', async () => {
      const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-naming-prompt-'));
      tempDirs.push(projectPath);

      const session = makeSession(projectPath);
      const mainConfig = await buildMainRunConfig(session, [], { skills: [], byName: new Map() });
      const leaderMap = buildLeaderHighFrequencyToolMap();

      // DEFAULT_CLOSURE_PROMPT checks
      expect(DEFAULT_CLOSURE_PROMPT).toContain('character-naming');
      expect(DEFAULT_CLOSURE_PROMPT).toContain('namingProfile');
      expect(DEFAULT_CLOSURE_PROMPT).toContain('asset_cards_update');
      expect(DEFAULT_CLOSURE_PROMPT).toContain('Canon');
      expect(DEFAULT_CLOSURE_PROMPT).toContain('驿丞');
      expect(DEFAULT_CLOSURE_PROMPT).toContain('掌柜');

      // buildMainRunConfig includes both DEFAULT_CLOSURE_PROMPT + Interaction Mode routing + Leader tool map
      expect(mainConfig.systemPrompt).toContain("skill({ name: 'character-naming' })");
      expect(mainConfig.systemPrompt).toContain('namingProfile');
      expect(mainConfig.systemPrompt).toContain('作者已定名');

      // Leader high-frequency tool map reinforces proactive trigger & anti-false-trigger
      expect(leaderMap).toContain('character-naming');
      expect(leaderMap).toContain('namingProfile');
      expect(leaderMap).toContain('驿丞/掌柜');
    });

    it('progressiveDisclosure aliases recall safe_entity_rename & asset_cards_update in Chinese while preserving 27 Level-1 resident tools and <64 KiB budget', () => {
      const publicTools = registry.all();

      for (const kw of ['改名', '换名', '重名', '撞名']) {
        const hits = listDeferredDomainCatalog(publicTools, { query: kw });
        expect(
          hits.some((item) => item.id === 'safe_entity_rename'),
          `query "${kw}" must recall safe_entity_rename`,
        ).toBe(true);
      }

      for (const kw of ['起名', '命名', '人物命名', '考据档案']) {
        const hits = listDeferredDomainCatalog(publicTools, { query: kw });
        expect(
          hits.some((item) => item.id === 'asset_cards_update'),
          `query "${kw}" must recall asset_cards_update`,
        ).toBe(true);
      }

      expect(RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
      const surface = buildProgressiveMcpToolSurface(publicTools, {
        sessionId: 'sess-naming-budget',
      });
      expect(surface.residentCount).toBe(30);
      expect(surface.withinBudget).toBe(true);
      expect(surface.residentBytes).toBeLessThan(65_536);
    });
  });

  describe('3. Background planners & brief-compiler zero-LLM existingCastNamesDigest + genre naming injection', () => {
    it('dispatch-planners injects existingCastNamesDigest & genre-matched namingStyleGuide from bundled references and gracefully falls back on missing path', () => {
      const projectDoc = {
        creative_brief: {
          genre_tags: ['西幻', '奇幻', '多文明'],
          rawRequirement: '七国文明交锋与议会秘史',
        },
        asset_cards: [
          { id: 'c1', type: 'character', name: '林照夜', basics: { aliases: ['夜鸦'] } },
          { id: 'c2', type: 'character', name: '林青崖' },
          { id: 'c3', type: 'character', name: '沈归舟' },
          { id: 'loc1', type: 'location', name: '雪境长港' },
        ],
      };

      const storyVars = buildStoryPlannerVars('规划第一卷三线大纲', projectDoc);
      expect(storyVars.existingCastNamesDigest).toContain('林照夜');
      expect(storyVars.existingCastNamesDigest).toContain('林青崖');
      expect(storyVars.existingCastNamesDigest).toContain('沈归舟');
      expect(storyVars.existingCastNamesDigest).not.toContain('雪境长港');
      expect(storyVars.existingCastNamesDigest).toContain('「林」(2人)');
      expect(storyVars.namingStyleGuide).toContain('cultural-prism-and-closed-sets.md');
      expect(storyVars.namingStyleGuide.length).toBeLessThanOrEqual(560);

      const episodeVars = buildEpisodePlannerVars('切分第一卷前十集', projectDoc);
      expect(episodeVars.existingCastNamesDigest).toBe(storyVars.existingCastNamesDigest);
      expect(episodeVars.namingStyleGuide).toBe(storyVars.namingStyleGuide);

      // Genre routing verifies historical / classical reference extraction
      const histCtx = buildProjectAutoNamingContext({
        assetCards: projectDoc.asset_cards,
        genreTags: ['历史', '古言', '权谋'],
        overviewText: '大明朝堂科举与宗族暗战',
      });
      expect(histCtx.referenceFile).toBe('classical-cn-and-global-etymology.md');
      expect(histCtx.usedFallback).toBe(false);
      expect(histCtx.namingStyleGuide).toContain('classical-cn-and-global-etymology.md');

      // Missing skills root silently falls back to built-in compact S/A/B/C rules without throwing
      const fallback = buildNamingStyleGuideForProject({
        genreTags: ['废土', '军事'],
        skillsRootOverride: path.join(os.tmpdir(), 'non-existent-closure-skills-root-xyz'),
      });
      expect(fallback.usedFallback).toBe(true);
      expect(fallback.referenceFile).toBe('tactical-dual-track-and-surnames.md');
      expect(fallback.guideText).toBe(FALLBACK_NAMING_RULES_SUMMARY);

      // Empty project stays zero-noise (Omission over Stub)
      const emptyStoryVars = buildStoryPlannerVars('刚起意', {});
      expect(emptyStoryVars.existingCastNamesDigest).toBe('');
      expect(emptyStoryVars.namingStyleGuide).toBe('');
    });

    it('dispatch-planners enforces P0 dual-track isolation & 00000 showcase sandbox Fail-Closed: adult character cards never leak into existingCastNamesDigest or asset_cards', async () => {
      const mixedCards = [
        { id: 'c1', type: 'character', name: '沈清川' },
        { id: 'c-adult-flag', type: 'character', name: '暗夜秘姬', adultOnly: true },
        { id: 'c-adult-scope', type: 'character', name: '红绡隐客', rating_scope: 'adult_only' },
        { id: 'c-adult-tag', type: 'character', name: '禁苑魅影', tags: ['adult_only'] },
      ];

      // 1. Pure helpers fail-closed by default (all-ages / unset / dual_track_hybrid)
      expect(extractCharacterAuditSummaries(mixedCards).map((c) => c.name)).toEqual(['沈清川']);

      const publicDoc = {
        creative_brief: {
          bookDistributionProfile: 'public_serialized',
          genre_tags: ['古言', '权谋'],
          rawRequirement: '朝堂博弈',
        },
        asset_cards: mixedCards,
      };
      const storyPublicVars = buildStoryPlannerVars('规划第一卷', publicDoc);
      expect(storyPublicVars.existingCastNamesDigest).toContain('沈清川');
      expect(storyPublicVars.existingCastNamesDigest).not.toContain('暗夜秘姬');
      expect(storyPublicVars.existingCastNamesDigest).not.toContain('红绡隐客');
      expect(storyPublicVars.existingCastNamesDigest).not.toContain('禁苑魅影');
      expect(storyPublicVars.asset_cards).not.toContain('暗夜秘姬');

      const episodeHybridVars = buildEpisodePlannerVars('切分前十集', {
        ...publicDoc,
        creative_brief: {
          ...publicDoc.creative_brief,
          bookDistributionProfile: 'dual_track_hybrid',
        },
      });
      expect(episodeHybridVars.existingCastNamesDigest).toContain('沈清川');
      expect(episodeHybridVars.existingCastNamesDigest).not.toContain('暗夜秘姬');
      expect(episodeHybridVars.existingCastNamesDigest).not.toContain('红绡隐客');
      expect(episodeHybridVars.existingCastNamesDigest).not.toContain('禁苑魅影');

      // 2. Genuine non-sandbox adult_native_r18 project includes adult characters
      const r18Doc = {
        meta: { id: 'proj-real-r18' },
        creative_brief: {
          bookDistributionProfile: 'adult_native_r18',
          genre_tags: ['现代言情'],
          rawRequirement: '成人向禁忌拉扯',
        },
        asset_cards: mixedCards,
      };
      const storyR18Vars = buildStoryPlannerVars('规划 R18 主线', r18Doc);
      expect(storyR18Vars.existingCastNamesDigest).toContain('沈清川');
      expect(storyR18Vars.existingCastNamesDigest).toContain('暗夜秘姬');

      // 3. 00000 showcase sandbox ALWAYS fails closed even when adult_native_r18 or allowAdult override is set
      const sandboxStoryVars = buildStoryPlannerVars(
        '沙盒测试',
        { ...r18Doc, meta: { id: '00000' } },
        '',
        [],
        undefined,
        { allowAdult: true },
      );
      expect(sandboxStoryVars.existingCastNamesDigest).toContain('沈清川');
      expect(sandboxStoryVars.existingCastNamesDigest).not.toContain('暗夜秘姬');
      expect(sandboxStoryVars.existingCastNamesDigest).not.toContain('红绡隐客');
      expect(sandboxStoryVars.existingCastNamesDigest).not.toContain('禁苑魅影');

      // 4. End-to-end executePlannerDispatch with real project.yaml + settings/writing-rules.json
      //    for both public_serialized and a `00000` sandbox directory
      const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-planner-dualtrack-'));
      const publicDir = path.join(tmpRoot, 'normal-public-book');
      const sandboxDir = path.join(tmpRoot, '00000');
      try {
        for (const [dir, profile] of [
          [publicDir, 'public_serialized'],
          [sandboxDir, 'adult_native_r18'],
        ] as const) {
          mkdirSync(path.join(dir, 'settings'), { recursive: true });
          writeFileSync(
            path.join(dir, 'project.yaml'),
            JSON.stringify({
              meta: { name: path.basename(dir) },
              creative_brief: { genre_tags: ['奇幻'], rawRequirement: '王城秘案' },
              asset_cards: mixedCards,
              outline_v2: { phases: [{ id: 'p1', title: '卷一' }] },
            }),
            'utf8',
          );
          writeFileSync(
            path.join(dir, 'settings', 'writing-rules.json'),
            JSON.stringify({ bookDistributionProfile: profile }),
            'utf8',
          );

          const capturedVars: Record<string, string>[] = [];
          const runAgentWithExplicitSystem = vi.fn(
            async (_sid, _role, vars: Record<string, string>) => {
              capturedVars.push(vars);
              return { content: '规划草案输出' };
            },
          );
          const executor = {
            runAgentWithExplicitSystem,
            executeSkillByName: vi.fn(),
            runSubagent: vi.fn(),
            runChapterChain: vi.fn(),
          };

          await dispatchStoryPlannerTool.execute(
            { intent: '规划第一卷' },
            {
              sessionId: 'sess-dt',
              projectPath: dir,
              abort: new AbortController().signal,
              skillExecutor: executor,
            },
          );
          await dispatchEpisodePlannerTool.execute(
            { intent: '切分第一卷' },
            {
              sessionId: 'sess-dt',
              projectPath: dir,
              abort: new AbortController().signal,
              skillExecutor: executor,
            },
          );

          expect(capturedVars).toHaveLength(2);
          for (const vars of capturedVars) {
            expect(vars.existingCastNamesDigest).toContain('沈清川');
            expect(vars.existingCastNamesDigest).not.toContain('暗夜秘姬');
            expect(vars.existingCastNamesDigest).not.toContain('红绡隐客');
            expect(vars.existingCastNamesDigest).not.toContain('禁苑魅影');
            expect(vars.asset_cards).not.toContain('暗夜秘姬');
          }
        }
      } finally {
        rmBestEffort(tmpRoot);
      }
    });

    it('brief-compiler-node injects existingCastNamesDigest & genre naming summary into dedicated namingContext while enforcing all-ages adult-card isolation', async () => {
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

      const res = await node.run({
        run: makeRun({
          chapter_brief_input: { episodeId: 'ep1', brief: { goal: '黑雾码头初遇新角色' } },
          scene_graph: sceneGraph,
          episode_outlines: episodes,
          creative_brief: {
            genre_tags: ['克苏鲁', '新怪谈', '悬疑'],
            rawRequirement: '跨年代神秘学异常收容与调查',
          },
          asset_cards: [
            { id: 'c1', type: 'character', name: '顾长河' },
            { id: 'c2', type: 'character', name: '顾听雪' },
            { id: 'c3', type: 'character', name: '温见微' },
            { id: 'c-adult', type: 'character', name: '禁忌魅魔秘密名', adultOnly: true },
          ],
        }),
        requirement: '',
      });

      const brief = res.artifact as {
        error?: boolean;
        preloadedSections?: { canonAndTerms?: string; namingContext?: string };
      };
      expect(brief.error).toBeUndefined();
      const namingContext = brief.preloadedSections?.namingContext ?? '';
      expect(namingContext).toContain('顾长河');
      expect(namingContext).toContain('顾听雪');
      expect(namingContext).toContain('温见微');
      expect(namingContext).toContain('「顾」(2人)');
      expect(namingContext).toContain('evolution-awakening-and-occult.md');
      // All-ages track must never leak adult-only character card names into existingCastNamesDigest!
      expect(namingContext).not.toContain('禁忌魅魔秘密名');
      expect(namingContext.length).toBeLessThanOrEqual(PRELOAD_BLOCK_CHAR_QUOTAS.namingContext);
    });

    it('story-planner, episode-planner and draft-writer YAML prompts all enforce compact tier naming discipline', () => {
      const storyYaml = readFileSync(path.join(PROMPTS_DIR, 'story-planner-agent.yaml'), 'utf8');
      const episodeYaml = readFileSync(
        path.join(PROMPTS_DIR, 'episode-planner-agent.yaml'),
        'utf8',
      );
      const writerYaml = readFileSync(path.join(PROMPTS_DIR, 'draft-writer-agent.yaml'), 'utf8');

      for (const [name, content] of [
        ['story-planner-agent.yaml', storyYaml],
        ['episode-planner-agent.yaml', episodeYaml],
        ['draft-writer-agent.yaml', writerYaml],
      ] as const) {
        expect(content, `${name} must contain naming discipline header`).toContain(
          '新角色分级命名纪律',
        );
        expect(content, `${name} must ban AI cliche names`).toContain('林辰/苏婉/叶玄/沈砚');
        expect(content, `${name} must ban unsupported cliche roots`).toContain(
          '轩/辰/凌/汐/墨/梓/昊',
        );
        expect(content, `${name} must enforce down-to-earth C-tier rule`).toContain('C 级');
      }

      expect(storyYaml).toContain('{{existingCastNamesDigest}}');
      expect(storyYaml).toContain('{{namingStyleGuide}}');
      expect(episodeYaml).toContain('{{existingCastNamesDigest}}');
      expect(episodeYaml).toContain('{{namingStyleGuide}}');
      expect(writerYaml).toContain('cast_declaration.present');
    });
  });
});
