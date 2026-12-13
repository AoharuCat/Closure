import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNIFIED_RETRIEVAL_TOOL_IDS } from '@closure/shared-contracts';
import {
  DEFAULT_CLOSURE_PROMPT,
  buildCouncilProtocolSegment,
  buildMainRunConfig,
} from '../src/runtime/workflow/systemPrompt';
import { buildLeaderHighFrequencyToolMap } from '../src/runtime/workflow/roleToolGuides';
import { COLD_START_SKILL_NAMES } from '../src/runtime/workflow/coldStartRouting';
import { EPISODE_PLANNER_CRAFT_GUIDE, STORY_PLANNER_CRAFT_GUIDE } from '../src/engine/craftGuide';
import {
  WAVE7_GUIDANCE_MAX_CHARS,
  compileChapterTypedWave7Guidance,
} from '../src/context/preWriteCraftInjection';
import { parseSkillFile } from '../src/skill/loader';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { clearExpandedToolsForSession } from '../src/tool/progressiveDisclosure';
import type { SessionState } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_SKILLS_ROOT = path.resolve(__dirname, '../../client/shell/resources/skills');
const PROMPTS_DIR = path.resolve(__dirname, '../prompts');

function makeSession(projectPath: string, overrides?: Partial<SessionState>): SessionState {
  return {
    id: 'narrative-depth-storycraft-test-session',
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

describe('Wave 8 twin skills (narrative-depth-architect & scene-storycraft-director) & full-stack pipeline embedding', () => {
  describe('1. Single-turn overlay restoration on top of active methodology (runtime E2E)', () => {
    let projectPath = '';
    let homePath = '';

    beforeEach(() => {
      projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-w8-twin-proj-'));
      homePath = mkdtempSync(path.join(os.tmpdir(), 'closure-w8-twin-home-'));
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

    async function runOverlayScenario(params: {
      baseMethodology: 'four-causes-method' | 'character-architect';
      overlaySkill: 'narrative-depth-architect' | 'scene-storycraft-director';
      refPath: string;
      expectedOverlayTool: string;
      expectedBaseToolAfterRestore: string;
    }) {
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
                  id: 'call-load-base',
                  name: 'skill',
                  arguments: JSON.stringify({ name: params.baseMethodology }),
                },
              ],
            };
          }
          if (phase === 'turn1-done') {
            return { content: `${params.baseMethodology} 已启动。`, finishReason: 'stop' as const };
          }
          if (phase === 'turn2-load-overlay') {
            phase = 'turn2-read-ref';
            return {
              content: '',
              finishReason: 'tool-use' as const,
              toolCalls: [
                {
                  id: 'call-load-overlay',
                  name: 'skill',
                  arguments: JSON.stringify({ name: params.overlaySkill }),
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
                    skill: params.overlaySkill,
                    path: params.refPath,
                  }),
                },
              ],
            };
          }
          if (phase === 'turn2-done') {
            return {
              content: '已完成单轮叠加参考表读取与方案推演。',
              finishReason: 'stop' as const,
            };
          }
          return { content: '继续底层方法论推进。', finishReason: 'stop' as const };
        },
      );

      const runtime = createWorkflowRuntime({ generate });
      const session = runtime.createSession({
        agentName: 'writer',
        projectPath,
        mode: 'execution',
      });

      // Turn 1: activate base methodology and seed 1 answered ask_author Q&A.
      await runtime.sendMessage({
        sessionId: session.id,
        content: '先启动底层方法论梳理主线',
        abortSignal: new AbortController().signal,
      });
      session.messages.push(
        {
          id: 'asst-base-q1',
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'ask-base-1',
              name: 'ask_author',
              arguments: JSON.stringify({ question: '核心目标？' }),
            },
          ],
          createdAt: Date.now(),
        },
        {
          id: 'tool-base-q1',
          role: 'tool',
          content: '作者回答：废土城邦底层信使破局',
          toolResults: [
            {
              toolCallId: 'ask-base-1',
              toolName: 'ask_author',
              output: '作者回答：废土城邦底层信使破局',
              metadata: { authorAnswer: { kind: 'write', text: '废土城邦底层信使破局' } },
            },
          ],
          createdAt: Date.now(),
        },
      );

      expect(activeSkillMod.readLatestActiveSkillMetadata(session.messages)).toMatchObject({
        name: params.baseMethodology,
        kind: 'methodology',
      });
      expect(disciplineMod.countAnsweredAskAuthors(session.messages)).toBe(1);

      // Turn 2: overlay twin skill -> read bundled reference -> finish turn cleanly.
      phase = 'turn2-load-overlay';
      const turn2Start = seenToolsPerCall.length;
      await runtime.sendMessage({
        sessionId: session.id,
        content: '顺带把这一段的宏大悖论/演出细节压测一遍',
        abortSignal: new AbortController().signal,
      });

      const overlayTools = new Set(seenToolsPerCall[turn2Start + 1] ?? []);
      expect(overlayTools.has('skill_resource_read')).toBe(true);
      expect(overlayTools.has('skill_resource_list')).toBe(true);
      expect(overlayTools.has('end_methodology')).toBe(true);
      expect(overlayTools.has(params.expectedOverlayTool)).toBe(true);
      for (const facadeId of UNIFIED_RETRIEVAL_TOOL_IDS) {
        expect(overlayTools.has(facadeId), `overlay must preserve ${facadeId}`).toBe(true);
      }

      const readRefResult = session.messages
        .filter((m) => m.role === 'tool')
        .flatMap((m) => m.toolResults ?? [])
        .find((tr) => tr.toolCallId === 'call-read-ref');
      expect(readRefResult?.output.trim().length).toBeGreaterThan(200);

      // After Turn 2 completes: underlying methodology & original Q&A count (1) are AUTOMATICALLY restored!
      expect(activeSkillMod.readLatestActiveSkillMetadata(session.messages)).toMatchObject({
        name: params.baseMethodology,
        kind: 'methodology',
      });
      expect(disciplineMod.readLatestMethodologyActivation(session.messages)).toEqual({
        status: 'active-methodology',
        skillName: params.baseMethodology,
      });
      expect(disciplineMod.countAnsweredAskAuthors(session.messages)).toBe(1);

      // Turn 3 starts with base methodology tools still active.
      phase = 'turn3-continue';
      const turn3Start = seenToolsPerCall.length;
      await runtime.sendMessage({
        sessionId: session.id,
        content: '继续推进底层方法论的下一问',
        abortSignal: new AbortController().signal,
      });
      const turn3Tools = new Set(seenToolsPerCall[turn3Start] ?? []);
      expect(turn3Tools.has(params.expectedBaseToolAfterRestore)).toBe(true);
      expect(turn3Tools.has('end_methodology')).toBe(true);
    }

    it('four-causes-method active (Q&A=1) -> overlay narrative-depth-architect -> skill_resource_read -> auto-restores four-causes-method & Q&A=1', async () => {
      await runOverlayScenario({
        baseMethodology: 'four-causes-method',
        overlaySkill: 'narrative-depth-architect',
        refPath: 'references/antagonist-dialectic-and-mirror.md',
        expectedOverlayTool: 'genre_contract_update',
        expectedBaseToolAfterRestore: 'creative_brief_update',
      });
    });

    it('character-architect active (Q&A=1) -> overlay scene-storycraft-director -> skill_resource_read -> auto-restores character-architect & Q&A=1', async () => {
      await runOverlayScenario({
        baseMethodology: 'character-architect',
        overlaySkill: 'scene-storycraft-director',
        refPath: 'references/protagonist-gravity-and-cast.md',
        expectedOverlayTool: 'scene_graph_update',
        expectedBaseToolAfterRestore: 'relationship_graph_update',
      });
    });
  });

  describe('2. Frontline prompts, council 80/20 hearing, cold-start body budget & anti-false-trigger red lines', () => {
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

    it('cold-start-* SKILL.md bodies strictly stay <= 4500 chars and cold-start-lightweight does not trigger heavy twin skills', () => {
      for (const name of COLD_START_SKILL_NAMES) {
        const skillFile = path.join(BUNDLED_SKILLS_ROOT, name, 'SKILL.md');
        const raw = readFileSync(skillFile, 'utf-8');
        const parsed = parseSkillFile(raw, skillFile);
        expect(parsed, `${name} must parse`).not.toBeNull();
        expect(
          parsed!.content.trim().length,
          `${name} body must stay <= 4500 chars`,
        ).toBeGreaterThan(200);
        expect(
          parsed!.content.trim().length,
          `${name} body must stay <= 4500 chars`,
        ).toBeLessThanOrEqual(4500);
      }

      const lightweightRaw = readFileSync(
        path.join(BUNDLED_SKILLS_ROOT, 'cold-start-lightweight', 'SKILL.md'),
        'utf-8',
      );
      expect(lightweightRaw).not.toContain('narrative-depth-architect');
      expect(lightweightRaw).not.toContain('scene-storycraft-director');

      // Also verify twin skill descriptions & appliesTo stay safely under systemPrompt 200-char cap
      for (const twinName of ['narrative-depth-architect', 'scene-storycraft-director']) {
        const twinFile = path.join(BUNDLED_SKILLS_ROOT, twinName, 'SKILL.md');
        const parsed = parseSkillFile(readFileSync(twinFile, 'utf-8'), twinFile);
        expect(parsed, `${twinName} must parse`).not.toBeNull();
        expect(Array.from(parsed!.description ?? '').length).toBeGreaterThan(20);
        expect(Array.from(parsed!.description ?? '').length).toBeLessThanOrEqual(200);
        expect(Array.from(parsed!.appliesTo ?? '').length).toBeGreaterThan(20);
        expect(Array.from(parsed!.appliesTo ?? '').length).toBeLessThanOrEqual(200);
      }
    });

    it('DEFAULT_CLOSURE_PROMPT, buildMainRunConfig, roleToolGuides & council protocol encode twin triggers, 5 red lines & 80/20 hearing', async () => {
      const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-w8-prompt-'));
      tempDirs.push(projectPath);

      const session = makeSession(projectPath, { creationMode: true });
      const mainConfig = await buildMainRunConfig(session, [], { skills: [], byName: new Map() });
      const toolMap = buildLeaderHighFrequencyToolMap();
      const councilSegment = buildCouncilProtocolSegment();

      for (const surface of [DEFAULT_CLOSURE_PROMPT, mainConfig.systemPrompt, toolMap]) {
        expect(surface).toContain('narrative-depth-architect');
        expect(surface).toContain('scene-storycraft-director');
        expect(surface).toContain('cold-start-lightweight');
        expect(surface).toContain('180');
        expect(surface).toContain('甲提乙附');
        expect(surface).toContain('摄像头');
        expect(surface).toContain('纯粹愉悦犯');
      }

      expect(councilSegment).toContain('反派 80/20 救世听证会');
      expect(councilSegment).toContain('三阶反派救世纲领');
      expect(councilSegment).toContain('禁止站桩口号辩经');
      // Council V1 template count remains exactly 17
      const councilEntries = councilSegment.match(/^- \*\*.+\*\*：/gm) ?? [];
      expect(councilEntries).toHaveLength(17);
    });
  });

  describe('3. Pre-write guidance budget (<= 450 chars), planner craftGuide & reader-audit anchors', () => {
    it('preWriteCraftInjection reinforces opening, dialogue_ensemble & climax_settlement while strictly honoring WAVE7_GUIDANCE_MAX_CHARS (450)', () => {
      const opening = compileChapterTypedWave7Guidance({ targetOrdinal: 0 });
      expect(opening).not.toBeNull();
      expect(opening!.text).toContain('冲突带设定');
      expect(opening!.text).toContain('≤180字');
      expect(opening!.charLength).toBeLessThanOrEqual(WAVE7_GUIDANCE_MAX_CHARS);

      const dialogue = compileChapterTypedWave7Guidance({
        targetOrdinal: 5,
        presentCharacterCount: 4,
        dialogueRatioTier: 'dialogue_driven',
      });
      expect(dialogue).not.toBeNull();
      expect(dialogue!.text).toContain('甲提乙附');
      expect(dialogue!.text).toContain('微转折');
      expect(dialogue!.text).toContain('旁观摄像头');
      expect(dialogue!.charLength).toBeLessThanOrEqual(WAVE7_GUIDANCE_MAX_CHARS);

      const climax = compileChapterTypedWave7Guidance({
        targetOrdinal: 8,
        unitPhase: 'climax',
        hasClimaxPlan: true,
      });
      expect(climax).not.toBeNull();
      expect(climax!.text).toContain('微物/称谓变化');
      expect(climax!.text).toContain('禁站桩口号辩经');
      expect(climax!.charLength).toBeLessThanOrEqual(WAVE7_GUIDANCE_MAX_CHARS);

      // Even when all 5 categories fire simultaneously, charLength MUST strictly stay <= 450
      const allFive = compileChapterTypedWave7Guidance({
        targetOrdinal: 0,
        unitPhase: 'climax',
        hasClimaxPlan: true,
        presentCharacterCount: 4,
        manipulationDirectiveCount: 1,
        hasCustomSystemTables: true,
        sceneCount: 3,
      });
      expect(allFive).not.toBeNull();
      expect(allFive!.categories).toHaveLength(5);
      expect(allFive!.charLength).toBeLessThanOrEqual(WAVE7_GUIDANCE_MAX_CHARS);
    });

    it('STORY_PLANNER_CRAFT_GUIDE & EPISODE_PLANNER_CRAFT_GUIDE encode 6 topologies, anti-camera, 3000-char intro, shimmer & five-relic epigraphs', () => {
      expect(STORY_PLANNER_CRAFT_GUIDE).toContain('六大抗膨胀长线拓扑');
      expect(STORY_PLANNER_CRAFT_GUIDE).toContain('禁连续两卷复用同型叙事流派');
      expect(STORY_PLANNER_CRAFT_GUIDE).toContain('闭合区域冲突并撬开一层深层真相');
      expect(STORY_PLANNER_CRAFT_GUIDE).toContain('主角三重义务');
      expect(STORY_PLANNER_CRAFT_GUIDE).toContain('旁观摄像头');
      expect(STORY_PLANNER_CRAFT_GUIDE).toContain('structure_strictness');

      expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('3000 字立人设');
      expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('微光蓄水');
      expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('五维器物残卷卷首语');
      expect(EPISODE_PLANNER_CRAFT_GUIDE).toContain('轻松日常');
    });

    it('reader-audit.yaml adds 3 concise optional anchors with light-genre exemption while keeping zero-tool contract & draft-writer-agent.yaml clean', () => {
      const readerAudit = readFileSync(path.join(PROMPTS_DIR, 'reader-audit.yaml'), 'utf-8');
      expect(readerAudit).toContain('严禁调用任何工具');
      expect(readerAudit).toContain('轻松日常');
      expect(readerAudit).toContain('>180 字');
      expect(readerAudit).toContain('摄像头化');
      expect(readerAudit).toContain('甲提乙附');
      expect(readerAudit).toContain('口号辩经');

      const draftWriterLines = readFileSync(
        path.join(PROMPTS_DIR, 'draft-writer-agent.yaml'),
        'utf-8',
      ).split(/\r?\n/);
      expect(draftWriterLines.length).toBeLessThanOrEqual(65);
    });
  });
});
