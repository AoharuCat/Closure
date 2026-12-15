import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { addMessage, createSession, getSession } from '../src/agent/session';
import { closeDb } from '../src/agent/persistence';
import { enforceToolPairIntegrity } from '../src/context/exemption';
import { executeModelToolCall } from '../src/gateway/pipeline';
import {
  clearActiveSkill,
  formatActiveMethodologyKeepAliveNote,
  parseActiveMethodologyKeepAliveNote,
  readActiveSkillMetadata,
  resolveActiveSkillLayers,
} from '../src/runtime/activeSkillState';
import {
  METHODOLOGY_QUESTION_NUDGE_MESSAGE,
  countAnsweredAskAuthors,
  countMethodologyAnsweredAskAuthors,
  hasMethodologyNudgeInCurrentRound,
  hasMethodologyUnansweredAskAuthor,
  hasUnansweredAskAuthor,
} from '../src/runtime/methodologyDiscipline';
import { RunStateStore } from '../src/runtime/runState';
import {
  FIRST_QUESTION_WRITE_BLOCK_MESSAGE,
  PENDING_QUESTION_WRITE_BLOCK_MESSAGE,
  assertToolAllowed,
  filterToolsForPolicy,
  shouldBlockWriteBeforeFirstAnswer,
  shouldBlockWriteForMethodologyRoute,
  shouldBlockWriteForPendingQuestion,
} from '../src/runtime/toolPolicy';
import {
  buildInteractionCapabilitySegment,
  buildRuntimeSystemPrompt,
} from '../src/runtime/workflow/systemPrompt';
import {
  prepareSessionContextWithCompaction,
  preserveActiveMethodologyAcrossCompaction,
} from '../src/runtime/workflow/skillAndCompactionRuntime';
import { buildSkillCatalog } from '../src/skill/catalog';
import { parseSkillFile } from '../src/skill/loader';
import { loadManifestSkill } from '../src/skill/runtime/manifestAdapter';
import { normalizeSkill } from '../src/skill/runtime/normalize';
import type { NormalizedSkill } from '../src/skill/types';
import { registerBuiltinTools } from '../src/tool/builtin';
import { defineTool } from '../src/tool/define';
import { endMethodologyTool } from '../src/tool/end-methodology';
import {
  RESIDENT_LEVEL1_TOOL_IDS,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  buildProgressiveMcpToolSurface,
  clearExpandedToolsForSession,
  getToolDisclosureThreshold,
} from '../src/tool/progressiveDisclosure';
import { registry } from '../src/tool/registry';
import { skillTool } from '../src/tool/skill';
import type { SessionMessage, ToolContext, ToolDefinition } from '../src/types';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTool(id: string): ToolDefinition {
  return defineTool({
    id,
    description: `stub tool ${id}`,
    parameters: z.object({}).passthrough(),
    execute: async () => ({ title: id, output: `ok:${id}` }),
  });
}

function makeSkillResultMsg(
  id: string,
  skill: {
    name: string;
    kind?: 'methodology';
    produces?: string;
    allowedTools?: string[];
    permission?: 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';
  },
  output = `# Skill: ${skill.name}`,
): SessionMessage {
  return {
    id,
    role: 'tool',
    content: output,
    createdAt: Date.now(),
    toolResults: [
      {
        toolCallId: `tc-${id}`,
        toolName: 'skill',
        output,
        metadata: { activeSkill: skill },
      },
    ],
  };
}

function makeAskAuthorMsg(
  id: string,
  answerKind: 'candidate' | 'write' | 'aborted',
): SessionMessage {
  return {
    id,
    role: 'tool',
    content: `answer:${answerKind}`,
    createdAt: Date.now(),
    toolResults: [
      {
        toolCallId: `tc-${id}`,
        toolName: 'ask_author',
        output: `answer:${answerKind}`,
        metadata: { authorAnswer: { kind: answerKind, text: 'author choice' } },
      },
    ],
  };
}

function makeNormalizedSkill(
  overrides: Partial<NormalizedSkill> & { name: string },
): NormalizedSkill {
  return {
    format: 'directory',
    location: '/tmp/skill',
    entryPath: '/tmp/skill/SKILL.md',
    prompt: `# ${overrides.name}\n核心步骤与约束`,
    workflowMode: 'prompt',
    assets: { references: [], scripts: [] },
    ...overrides,
  };
}

describe('Wave 8B Skill State Machine, Overlay Gates, Subagent Isolation & Compaction Hardening', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    clearExpandedToolsForSession();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      closeDb(dir);
      rmBestEffort(dir);
    }
  });

  // ── P0-2: Overlay cannot bypass underlying methodology write gates ──────────

  describe('P0-2: Overlay cannot bypass underlying methodology Rule A / R8 / Rule B write gates', () => {
    it('freezes business writes and spawns under an overlay when underlying methodology has answered=0 or unanswered ask_author, while allowing readonly/skill/draft/present tools', async () => {
      const projectPath = makeTempDir('closure-p02-');
      const visibleTools = [
        makeTool('asset_cards_update'),
        makeTool('creative_brief_update'),
        makeTool('outline_update'),
        makeTool('scene_graph_update'),
        makeTool('spawn_agent'),
        makeTool('recall_story'),
        makeTool('skill'),
        makeTool('skill_resource_read'),
        makeTool('ask_author'),
        makeTool('end_methodology'),
        makeTool('workbench_write_draft'),
        makeTool('present_result'),
      ];
      const ctx: ToolContext = {
        sessionId: 'sess-p02',
        projectPath,
        abort: new AbortController().signal,
      };
      const overlayOverUnansweredMethodology = {
        allowedTools: ['asset_cards_update', 'card_schema_read'],
        kind: undefined,
        produces: undefined,
        underlyingMethodologyKind: 'methodology' as const,
        underlyingMethodologyProduces: 'story-premise',
      };

      // R8: answeredAskAuthorCount === 0 blocks business write tools even when overlay whitelists them
      for (const writeTool of [
        'asset_cards_update',
        'creative_brief_update',
        'outline_update',
        'scene_graph_update',
      ]) {
        expect(
          shouldBlockWriteBeforeFirstAnswer({
            toolName: writeTool,
            activeSkillKind: undefined,
            underlyingMethodologyKind: 'methodology',
            underlyingMethodologyProduces: 'story-premise',
            answeredAskAuthorCount: 0,
          }),
        ).toBe(true);

        const res = await executeModelToolCall({
          call: { id: `c-${writeTool}`, name: writeTool, arguments: '{}' },
          ctx,
          visibleTools,
          sessionMode: 'execution',
          activeSkill: overlayOverUnansweredMethodology,
          methodology: {
            pendingQuestionAtDispatch: false,
            batchHasAskAuthor: false,
            historyHasUnansweredAskAuthor: false,
            answeredAskAuthorCount: 0,
          },
          sessionId: 'sess-p02',
          sourceMessageId: 'src-1',
          callIndex: 0,
        });
        expect(res.content).toBe(FIRST_QUESTION_WRITE_BLOCK_MESSAGE);
      }

      // Rule A: unanswered ask_author on underlying methodology also freezes write tools AND spawn_agent
      for (const blockedTool of ['asset_cards_update', 'spawn_agent']) {
        expect(
          shouldBlockWriteForPendingQuestion({
            toolName: blockedTool,
            hasPendingQuestion: false,
            historyHasUnansweredAskAuthor: true,
            activeSkillKind: undefined,
            underlyingMethodologyKind: 'methodology',
          }),
        ).toBe(true);

        const res = await executeModelToolCall({
          call: { id: `c-ra-${blockedTool}`, name: blockedTool, arguments: '{}' },
          ctx,
          visibleTools,
          sessionMode: 'execution',
          activeSkill: overlayOverUnansweredMethodology,
          methodology: {
            pendingQuestionAtDispatch: false,
            batchHasAskAuthor: false,
            historyHasUnansweredAskAuthor: true,
            answeredAskAuthorCount: 1,
          },
          sessionId: 'sess-p02',
          sourceMessageId: 'src-2',
          callIndex: 0,
        });
        expect(res.content).toBe(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
      }

      // Readonly, skill, skill_resource_*, ask_author, end_methodology, workbench_write_draft, present_result remain allowed
      for (const safeTool of [
        'recall_story',
        'skill',
        'skill_resource_read',
        'ask_author',
        'end_methodology',
        'workbench_write_draft',
      ]) {
        expect(
          shouldBlockWriteBeforeFirstAnswer({
            toolName: safeTool,
            underlyingMethodologyKind: 'methodology',
            underlyingMethodologyProduces: 'story-premise',
            answeredAskAuthorCount: 0,
          }),
        ).toBe(false);
        expect(
          shouldBlockWriteForPendingQuestion({
            toolName: safeTool,
            hasPendingQuestion: true,
            underlyingMethodologyKind: 'methodology',
          }),
        ).toBe(false);
      }
    });

    it('allows overlay whitelisted write tools once underlying methodology has answered >= 1 and no unanswered question, while unrestricted overlay still honors Rule B', async () => {
      const projectPath = makeTempDir('closure-p02-pass-');
      const visibleTools = [makeTool('asset_cards_update'), makeTool('scene_graph_update')];
      const ctx: ToolContext = {
        sessionId: 'sess-p02-pass',
        projectPath,
        abort: new AbortController().signal,
      };

      // Overlay explicitly whitelists asset_cards_update + underlying methodology answered >= 1 -> ALLOWED
      expect(
        shouldBlockWriteForMethodologyRoute({
          toolName: 'asset_cards_update',
          underlyingMethodologyKind: 'methodology',
          underlyingMethodologyProduces: 'story-premise',
          activeSkillAllowedTools: ['asset_cards_update'],
        }),
      ).toBe(false);

      const allowedRes = await executeModelToolCall({
        call: { id: 'c-ok', name: 'asset_cards_update', arguments: '{}' },
        ctx,
        visibleTools,
        sessionMode: 'execution',
        activeSkill: {
          allowedTools: ['asset_cards_update'],
          underlyingMethodologyKind: 'methodology',
          underlyingMethodologyProduces: 'story-premise',
        },
        methodology: {
          pendingQuestionAtDispatch: false,
          batchHasAskAuthor: false,
          historyHasUnansweredAskAuthor: false,
          answeredAskAuthorCount: 1,
        },
        sessionId: 'sess-p02-pass',
        sourceMessageId: 'src-3',
        callIndex: 0,
      });
      expect(allowedRes.content).toBe('ok:asset_cards_update');

      // Unrestricted overlay (no allowedTools) still respects underlying methodology's produces Rule B
      expect(
        shouldBlockWriteForMethodologyRoute({
          toolName: 'scene_graph_update',
          underlyingMethodologyKind: 'methodology',
          underlyingMethodologyProduces: 'story-premise',
          activeSkillAllowedTools: undefined,
        }),
      ).toBe(true);
    });
  });

  // ── P0-3: inClearedOverlay + methodology_nudge swallows answers ─────────────

  describe('P0-3: methodology_nudge clears inClearedOverlay so nudged ask_author answers land in base bucket', () => {
    it('records answered and aborted ask_author after methodology_nudge into base methodology bucket', () => {
      const messages: SessionMessage[] = [
        makeSkillResultMsg('m1', {
          name: 'four-causes-method',
          kind: 'methodology',
          produces: 'story-premise',
        }),
        makeSkillResultMsg('o1', {
          name: 'character-naming',
          allowedTools: ['asset_cards_update'],
        }),
      ];
      expect(clearActiveSkill(messages, { onlyNonMethodology: true })).toBe(true);
      expect(resolveActiveSkillLayers(messages).methodology?.skill.name).toBe('four-causes-method');
      expect(resolveActiveSkillLayers(messages).overlay).toBeUndefined();

      // Inject methodology_nudge followed by nudged ask_author answer
      messages.push(
        {
          id: 'nudge-1',
          role: 'user',
          kind: 'methodology_nudge',
          content: METHODOLOGY_QUESTION_NUDGE_MESSAGE,
          createdAt: Date.now(),
        },
        makeAskAuthorMsg('ask-after-nudge', 'candidate'),
      );

      expect(hasMethodologyNudgeInCurrentRound(messages)).toBe(true);
      expect(countAnsweredAskAuthors(messages)).toBe(1);
      expect(countMethodologyAnsweredAskAuthors(messages)).toBe(1);
      expect(hasUnansweredAskAuthor(messages)).toBe(false);
      expect(hasMethodologyUnansweredAskAuthor(messages)).toBe(false);

      // Aborted follow-up ask_author is also tracked accurately on base
      messages.push(makeAskAuthorMsg('ask-aborted', 'aborted'));
      expect(hasUnansweredAskAuthor(messages)).toBe(true);
      expect(hasMethodologyUnansweredAskAuthor(messages)).toBe(true);
    });
  });

  // ── P0-4 + #671: Subagent guardrails, child overlay non-narrowing & VM isolation ──

  describe('P0-4 & #671: Subagent readonly creative skill guardrails, child overlay non-narrowing & legacy VM isolation', () => {
    it('buildRuntimeSystemPrompt excludeMethodologySkills hides methodology & cold-start-* while keeping creative overlays', async () => {
      const projectPath = makeTempDir('closure-p04-prompt-');
      const catalog = {
        skills: [
          makeNormalizedSkill({
            name: 'four-causes-method',
            kind: 'methodology',
            description: '四因说方法论',
          }),
          makeNormalizedSkill({ name: 'cold-start-thorough', description: '精雕开书' }),
          makeNormalizedSkill({ name: 'character-naming', description: '全题材人物命名师' }),
          makeNormalizedSkill({ name: 'narrative-depth-architect', description: '宏大叙事架构师' }),
          makeNormalizedSkill({ name: 'scene-storycraft-director', description: '单章演出导演' }),
        ],
        byName: new Map(),
      };
      const session = createSession({
        projectPath,
        agentName: 'story-planner',
        sessionRole: 'child',
      });
      const prompt = await buildRuntimeSystemPrompt(session, [], catalog, {
        includeSkills: true,
        excludeColdStartSkills: true,
        excludeMethodologySkills: true,
      });
      const availableSection = prompt.slice(prompt.indexOf('## Available Skills'));
      expect(availableSection).not.toContain('`four-causes-method`');
      expect(availableSection).not.toContain('`cold-start-thorough`');
      expect(availableSection).toContain('`character-naming`');
      expect(availableSection).toContain('`narrative-depth-architect`');
      expect(availableSection).toContain('`scene-storycraft-director`');
    });

    it('skillTool refuses methodology and cold-start-* without questionChannel or in child sessions, while allowing creative overlays', async () => {
      const projectPath = makeTempDir('closure-p04-skill-');
      const childSession = createSession({
        projectPath,
        agentName: 'story-planner',
        sessionRole: 'child',
      });
      const skillsByName: Record<string, NormalizedSkill> = {
        'four-causes-method': makeNormalizedSkill({
          name: 'four-causes-method',
          kind: 'methodology',
        }),
        'cold-start-lightweight': makeNormalizedSkill({ name: 'cold-start-lightweight' }),
        'character-naming': makeNormalizedSkill({
          name: 'character-naming',
          allowedTools: ['asset_cards_update'],
        }),
      };
      const skillExecutor = {
        loadSkill: vi.fn(async (_sid: string, name: string) => skillsByName[name]),
      };

      // Child session (even if questionChannel were somehow injected) cannot load methodology or cold-start-*
      const refusedMethod = await skillTool.execute(
        { name: 'four-causes-method' },
        {
          sessionId: childSession.id,
          projectPath,
          abort: new AbortController().signal,
          skillExecutor,
          spawnDepth: 1,
        },
      );
      expect(refusedMethod.metadata?.ok).toBe(false);
      expect(refusedMethod.metadata?.reason).toBe('subagent-interactive-skill-forbidden');
      expect(refusedMethod.output).toContain('character-naming');
      expect(refusedMethod.output).toContain('character-craft-architect');
      expect(refusedMethod.metadata?.activeSkill).toBeUndefined();

      const refusedColdStart = await skillTool.execute(
        { name: 'cold-start-lightweight' },
        {
          sessionId: childSession.id,
          projectPath,
          abort: new AbortController().signal,
          skillExecutor,
          spawnDepth: 0,
        },
      );
      expect(refusedColdStart.metadata?.ok).toBe(false);
      expect(refusedColdStart.metadata?.reason).toBe('subagent-interactive-skill-forbidden');

      // Non-methodology creative overlay IS allowed for child without questionChannel
      const allowedOverlay = await skillTool.execute(
        { name: 'character-naming' },
        {
          sessionId: childSession.id,
          projectPath,
          abort: new AbortController().signal,
          skillExecutor,
          spawnDepth: 1,
        },
      );
      expect(allowedOverlay.metadata?.activeSkill).toMatchObject({ name: 'character-naming' });
    });

    it('#671 P0-1: story-planner, episode-planner, and draft-writer keep their own pre-authorized tools after loading character-naming overlay', async () => {
      const projectPath = makeTempDir('closure-671-child-');
      const namingOverlay = {
        name: 'character-naming',
        allowedTools: ['asset_cards_update', 'card_schema_read', 'recall_story'],
        kind: undefined,
      };
      const ctx: ToolContext = {
        sessionId: 'child-671',
        projectPath,
        abort: new AbortController().signal,
      };

      // 1) story-planner keeps outline_update & scene_graph_update, but stays barred from draft-writer consultation tools
      const storyPlannerTools = [
        makeTool('outline_update'),
        makeTool('scene_graph_update'),
        makeTool('skill'),
        makeTool('recall_story'),
        makeTool('request_deep_research'),
      ];
      const storyVisible = filterToolsForPolicy({
        tools: storyPlannerTools,
        sessionMode: 'execution',
        activeSkillName: namingOverlay.name,
        activeSkillAllowedTools: namingOverlay.allowedTools,
        sessionRole: 'child',
        workflowId: 'story-planner',
      });
      expect(storyVisible.map((t) => t.id)).toContain('outline_update');
      expect(storyVisible.map((t) => t.id)).toContain('scene_graph_update');
      expect(storyVisible.map((t) => t.id)).not.toContain('request_deep_research');

      const storyExec = await executeModelToolCall({
        call: { id: 'sp-1', name: 'outline_update', arguments: '{}' },
        ctx,
        visibleTools: storyVisible,
        sessionMode: 'execution',
        activeSkill: { allowedTools: namingOverlay.allowedTools },
        methodology: {
          pendingQuestionAtDispatch: false,
          batchHasAskAuthor: false,
          historyHasUnansweredAskAuthor: false,
          answeredAskAuthorCount: 0,
        },
        sessionId: 'child-671',
        sessionRole: 'child',
        workflowId: 'story-planner',
        sourceMessageId: 'src-sp',
        callIndex: 0,
      });
      expect(storyExec.content).toBe('ok:outline_update');

      // 2) episode-planner keeps episode_outlines_update
      const episodeTools = [
        makeTool('episode_outlines_update'),
        makeTool('skill'),
        makeTool('recall_story'),
      ];
      const episodeVisible = filterToolsForPolicy({
        tools: episodeTools,
        sessionMode: 'execution',
        activeSkillName: namingOverlay.name,
        activeSkillAllowedTools: namingOverlay.allowedTools,
        sessionRole: 'child',
        workflowId: 'episode-planner',
      });
      expect(episodeVisible.map((t) => t.id)).toContain('episode_outlines_update');

      const episodeExec = await executeModelToolCall({
        call: { id: 'ep-1', name: 'episode_outlines_update', arguments: '{}' },
        ctx,
        visibleTools: episodeVisible,
        sessionMode: 'execution',
        activeSkill: { allowedTools: namingOverlay.allowedTools },
        methodology: {
          pendingQuestionAtDispatch: false,
          batchHasAskAuthor: false,
          historyHasUnansweredAskAuthor: false,
          answeredAskAuthorCount: 0,
        },
        sessionId: 'child-671',
        sessionRole: 'child',
        workflowId: 'episode-planner',
        sourceMessageId: 'src-ep',
        callIndex: 0,
      });
      expect(episodeExec.content).toBe('ok:episode_outlines_update');

      // 3) draft-writer keeps request_deep_research & consult_plot_council
      const writerTools = [
        makeTool('request_deep_research'),
        makeTool('consult_plot_council'),
        makeTool('skill'),
        makeTool('recall_story'),
      ];
      const writerVisible = filterToolsForPolicy({
        tools: writerTools,
        sessionMode: 'discussion',
        activeSkillName: namingOverlay.name,
        activeSkillAllowedTools: namingOverlay.allowedTools,
        sessionRole: 'child',
        workflowId: 'chapter-chain-writer',
      });
      expect(writerVisible.map((t) => t.id)).toContain('request_deep_research');
      expect(writerVisible.map((t) => t.id)).toContain('consult_plot_council');

      const writerExec = await executeModelToolCall({
        call: { id: 'wr-1', name: 'request_deep_research', arguments: '{}' },
        ctx,
        visibleTools: writerVisible,
        sessionMode: 'discussion',
        activeSkill: { allowedTools: namingOverlay.allowedTools },
        methodology: {
          pendingQuestionAtDispatch: false,
          batchHasAskAuthor: false,
          historyHasUnansweredAskAuthor: false,
          answeredAskAuthorCount: 0,
        },
        sessionId: 'child-671',
        sessionRole: 'child',
        workflowId: 'chapter-chain-writer',
        sourceMessageId: 'src-wr',
        callIndex: 0,
      });
      expect(writerExec.content).toBe('ok:request_deep_research');
    });
  });

  // ── P0-5: Compaction keep-alive for active methodology ─────────────────────

  describe('P0-5: Context compaction preserves active methodology & Q&A counts without resurrecting cleared overlays', () => {
    it('manualCompactSession keeps active methodology alive, rehydrates instructions, avoids double-counting retained answers, and ignores cleared overlays', async () => {
      const projectPath = makeTempDir('closure-p05-manual-');
      const skillDir = path.join(projectPath, '.closure', 'skills', 'test-methodology');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        [
          '---',
          'name: test-methodology',
          'kind: methodology',
          'produces: story-premise',
          'description: 测试方法论',
          '---',
          '# 测试方法论规则',
          '必须一问一停引导作者定下核心冲突。',
        ].join('\n'),
        'utf-8',
      );

      const runtime = createWorkflowRuntime({
        generate: vi.fn(async () => ({
          content: '## 压缩摘要\n- 保留核心设定与问答进展',
          finishReason: 'stop',
        })),
        runState: new RunStateStore(),
      });
      const session = runtime.createSession({ projectPath, agentName: 'writer' });

      // Methodology loaded early (will be compacted away) + 1 compacted answer + 1 cleared overlay
      const earlyMethodMsg = makeSkillResultMsg('m-early', {
        name: 'test-methodology',
        kind: 'methodology',
        produces: 'story-premise',
        allowedTools: ['creative_brief_update'],
      });
      const clearedOverlayMsg = makeSkillResultMsg('o-cleared', {
        name: 'character-naming',
        allowedTools: ['asset_cards_update'],
      });
      addMessage(session.id, { id: 'u0', role: 'user', content: '开始设计故事前提', createdAt: 1 });
      addMessage(session.id, {
        id: 'a-m-early',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-m-early', name: 'skill', arguments: '{"name":"test-methodology"}' }],
        createdAt: 2,
      });
      addMessage(session.id, earlyMethodMsg);
      addMessage(session.id, {
        id: 'a-ask-1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-ask-1', name: 'ask_author', arguments: '{"question":"核心冲突？"}' }],
        createdAt: 3,
      });
      addMessage(session.id, makeAskAuthorMsg('ask-1', 'candidate'));
      addMessage(session.id, {
        id: 'a-o-cleared',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-o-cleared', name: 'skill', arguments: '{"name":"character-naming"}' },
        ],
        createdAt: 4,
      });
      addMessage(session.id, clearedOverlayMsg);
      expect(clearActiveSkill(session, { onlyNonMethodology: true })).toBe(true);

      // Fill enough conversation messages so early messages (incl. ask-1) are compacted while recent ones (incl. ask-2) are retained
      for (let i = 0; i < 8; i += 1) {
        addMessage(session.id, {
          id: `filler-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `历史讨论段落 ${i}: ${'讨论细节 '.repeat(120)}`,
          createdAt: 10 + i,
        });
      }
      addMessage(session.id, {
        id: 'a-ask-2',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-ask-2', name: 'ask_author', arguments: '{"question":"主角欲望？"}' }],
        createdAt: 25,
      });
      addMessage(session.id, makeAskAuthorMsg('ask-2', 'write'));
      addMessage(session.id, {
        id: 'u-last',
        role: 'user',
        content: '继续下一个问题',
        createdAt: 30,
      });

      expect(session.skillRunState).toBeUndefined();
      expect(countMethodologyAnsweredAskAuthors(session.messages)).toBe(2);

      const compacted = await runtime.manualCompactSession(session.id);
      expect(compacted).toBe(true);

      const updated = getSession(session.id)!;
      // 1) Rehydrated skill content appears in compactedSummary
      expect(updated.contextState?.compactedSummary).toContain('test-methodology');
      expect(updated.contextState?.compactedSummary).toContain('必须一问一停引导作者定下核心冲突');
      // 2) resolveActiveSkillLayers still resolves underlying methodology (and NOT cleared overlay!)
      const layersAfter = resolveActiveSkillLayers(updated.messages);
      expect(layersAfter.methodology?.skill.name).toBe('test-methodology');
      expect(layersAfter.methodology?.skill.produces).toBe('story-premise');
      expect(layersAfter.overlay).toBeUndefined();
      // 3) Exact Q&A count preserved across compacted + retained boundary (zero double-counting!)
      expect(countMethodologyAnsweredAskAuthors(updated.messages)).toBe(2);
      expect(countAnsweredAskAuthors(updated.messages)).toBe(2);

      // 4) Subsequent end_methodology cleanly exits the kept-alive methodology
      const endRes = await endMethodologyTool.execute(
        {},
        {
          sessionId: session.id,
          projectPath,
          abort: new AbortController().signal,
        },
      );
      expect(endRes.metadata?.exitedKind).toBe('methodology');
      addMessage(session.id, {
        id: 'end-after-compact',
        role: 'tool',
        content: endRes.output,
        createdAt: Date.now(),
        toolResults: [
          {
            toolCallId: 'tc-end',
            toolName: 'end_methodology',
            output: endRes.output,
            metadata: endRes.metadata,
          },
        ],
      });
      expect(
        resolveActiveSkillLayers(getSession(session.id)!.messages).methodology,
      ).toBeUndefined();
    });

    it('prepareSessionContextWithCompaction preserves active methodology & Q&A counts on automatic compaction', async () => {
      const projectPath = makeTempDir('closure-p05-auto-');
      const skillDir = path.join(projectPath, '.closure', 'skills', 'auto-methodology');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: auto-methodology\nkind: methodology\nproduces: scene-design\n---\n# 自动压缩保活测试规则',
        'utf-8',
      );
      const session = createSession({ projectPath, agentName: 'writer' });
      addMessage(session.id, {
        id: 'a-m-auto',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-m-auto', name: 'skill', arguments: '{"name":"auto-methodology"}' }],
        createdAt: 1,
      });
      addMessage(
        session.id,
        makeSkillResultMsg('m-auto', {
          name: 'auto-methodology',
          kind: 'methodology',
          produces: 'scene-design',
        }),
      );
      addMessage(session.id, {
        id: 'a-ask-auto-1',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-ask-auto-1', name: 'ask_author', arguments: '{"question":"场景目标？"}' },
        ],
        createdAt: 2,
      });
      addMessage(session.id, makeAskAuthorMsg('ask-auto-1', 'candidate'));
      for (let i = 0; i < 26; i += 1) {
        addMessage(session.id, {
          id: `auto-filler-${i}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `自动压缩测试消息 ${i}: ${'长文本上下文讨论内容 '.repeat(550)}`,
          createdAt: 100 + i,
        });
      }

      const prepared = await prepareSessionContextWithCompaction({
        sessionId: session.id,
        systemPrompt: 'system',
        generate: async () => ({ content: '## Auto Summary\n- 已推进场景设计' }),
        abort: new AbortController().signal,
        contextWindowTokens: 60_000,
      });

      expect(prepared.compactionOccurred).toBe(true);
      expect(resolveActiveSkillLayers(prepared.messages).methodology?.skill.name).toBe(
        'auto-methodology',
      );
      expect(countMethodologyAnsweredAskAuthors(prepared.messages)).toBe(1);
    });

    it('#691 Blocker-1 (Repro A): 2nd compaction replaces prior keepAliveNote in-place without stacking or losing answered/hasNudge', () => {
      const skill = {
        name: 'four-causes-method',
        kind: 'methodology' as const,
        produces: 'story-premise',
        allowedTools: ['creative_brief_update'],
      };
      const priorKeepAlive: SessionMessage = {
        id: 'ka-1',
        role: 'user',
        kind: 'session_state_note',
        retention: 'critical',
        content: formatActiveMethodologyKeepAliveNote({
          skill,
          answeredAskAuthorCount: 1,
          historyHasUnansweredAskAuthor: false,
          hasNudge: true,
        }),
        createdAt: 1,
      };
      const danglingAskAssistant: SessionMessage = {
        id: 'a-dangling',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-dangling', name: 'ask_author', arguments: '{"question":"下一步方向？"}' },
        ],
        createdAt: 2,
      };
      const tailUser: SessionMessage = {
        id: 'u-tail',
        role: 'user',
        content: '继续',
        createdAt: 3,
      };
      const preCompactMessages: SessionMessage[] = [priorKeepAlive, danglingAskAssistant, tailUser];
      // Simulate 2nd compaction retaining priorKeepAlive and tailUser while evicting the unpaired danglingAskAssistant
      const retained: SessionMessage[] = [priorKeepAlive, tailUser];

      const reconciled = preserveActiveMethodologyAcrossCompaction({
        preCompactMessages,
        retained,
        preCompactMethodology: skill,
      });

      const keepAliveMsgs = reconciled.filter(
        (m) => parseActiveMethodologyKeepAliveNote(m) !== undefined,
      );
      expect(keepAliveMsgs).toHaveLength(1); // Replaced in-place, never stacked!
      expect(resolveActiveSkillLayers(reconciled).methodology?.skill.name).toBe(
        'four-causes-method',
      );
      expect(countMethodologyAnsweredAskAuthors(reconciled)).toBe(1); // R8 NOT re-locked!
      expect(hasMethodologyUnansweredAskAuthor(reconciled)).toBe(true); // Dangling gap preserved!
      expect(hasMethodologyNudgeInCurrentRound(reconciled)).toBe(true); // hasNudge preserved!
    });

    it('#691 Blocker-1 (Repro B): 2nd compaction never silently wipes Rule A historyHasUnansweredAskAuthor from prior keepAliveNote', () => {
      const skill = {
        name: 'character-architect',
        kind: 'methodology' as const,
        produces: 'character-design',
        allowedTools: ['asset_cards_update'],
      };
      const priorKeepAlive: SessionMessage = {
        id: 'ka-unanswered',
        role: 'user',
        kind: 'session_state_note',
        retention: 'critical',
        content: formatActiveMethodologyKeepAliveNote({
          skill,
          answeredAskAuthorCount: 0,
          historyHasUnansweredAskAuthor: true,
          hasNudge: false,
        }),
        createdAt: 1,
      };
      const askCall: SessionMessage = {
        id: 'a-q2',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-q2', name: 'ask_author', arguments: '{"question":"背景？"}' }],
        createdAt: 2,
      };
      const askRes = makeAskAuthorMsg('q2', 'candidate');
      const tailUser: SessionMessage = {
        id: 'u-tail-b',
        role: 'user',
        content: '继续',
        createdAt: 4,
      };
      const preCompactMessages: SessionMessage[] = [priorKeepAlive, askCall, askRes, tailUser];
      // Simulate 2nd compaction evicting askCall + askRes while retaining priorKeepAlive + tailUser
      const retained: SessionMessage[] = [priorKeepAlive, tailUser];

      const reconciled = preserveActiveMethodologyAcrossCompaction({
        preCompactMessages,
        retained,
        preCompactMethodology: skill,
      });

      const keepAliveMsgs = reconciled.filter(
        (m) => parseActiveMethodologyKeepAliveNote(m) !== undefined,
      );
      expect(keepAliveMsgs).toHaveLength(1);
      expect(countMethodologyAnsweredAskAuthors(reconciled)).toBe(1);
      expect(hasMethodologyUnansweredAskAuthor(reconciled)).toBe(true); // Rule A stays active!
      expect(hasUnansweredAskAuthor(reconciled)).toBe(true);
    });

    it('#691 Blocker-1 (Repro C): parallel [skill, ask_author] inside the same tool message preserves full answered count across compaction', () => {
      const skill = {
        name: 'six-step-method',
        kind: 'methodology' as const,
        produces: 'scene-design',
        allowedTools: ['scene_graph_update'],
      };
      const parallelAssistant: SessionMessage = {
        id: 'a-parallel',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-p-skill', name: 'skill', arguments: '{"name":"six-step-method"}' },
          { id: 'tc-p-ask1', name: 'ask_author', arguments: '{"question":"第一步？"}' },
        ],
        createdAt: 1,
      };
      const parallelToolMsg: SessionMessage = {
        id: 't-parallel',
        role: 'tool',
        content: 'parallel',
        createdAt: 2,
        toolResults: [
          {
            toolCallId: 'tc-p-skill',
            toolName: 'skill',
            output: '# Skill: six-step-method',
            metadata: { activeSkill: skill },
          },
          {
            toolCallId: 'tc-p-ask1',
            toolName: 'ask_author',
            output: 'answer:candidate',
            metadata: { authorAnswer: { kind: 'candidate', text: '选 A' } },
          },
        ],
      };
      const secondAskCall: SessionMessage = {
        id: 'a-p-ask2',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-p-ask2', name: 'ask_author', arguments: '{"question":"第二步？"}' }],
        createdAt: 3,
      };
      const secondAskRes = makeAskAuthorMsg('p-ask2', 'write');
      const thirdAskCall: SessionMessage = {
        id: 'a-p-ask3',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-p-ask3', name: 'ask_author', arguments: '{"question":"第三步？"}' }],
        createdAt: 5,
      };
      const thirdAskRes = makeAskAuthorMsg('p-ask3', 'candidate');
      const preCompactMessages: SessionMessage[] = [
        parallelAssistant,
        parallelToolMsg,
        secondAskCall,
        secondAskRes,
        thirdAskCall,
        thirdAskRes,
      ];
      // Simulate compaction keeping exempted parallelToolMsg + recent thirdAskCall/thirdAskRes while compacting secondAskCall/secondAskRes
      const retained: SessionMessage[] = [
        parallelAssistant,
        parallelToolMsg,
        thirdAskCall,
        thirdAskRes,
      ];

      expect(countMethodologyAnsweredAskAuthors(preCompactMessages)).toBe(3);

      const reconciled = preserveActiveMethodologyAcrossCompaction({
        preCompactMessages,
        retained,
        preCompactMethodology: skill,
      });

      expect(resolveActiveSkillLayers(reconciled).methodology?.skill.name).toBe('six-step-method');
      // Exact total = 3 (1 from parallelToolMsg + 1 compacted secondAskRes seeded in keepAliveNote + 1 retained thirdAskRes = 3!)
      expect(countMethodologyAnsweredAskAuthors(reconciled)).toBe(3);
      expect(countAnsweredAskAuthors(reconciled)).toBe(3);
    });

    it('#694 Blocker-4: skips contiguous sibling role="tool" messages in parallel batches so keepAliveNote never splits tool pairs or orphans sibling results', () => {
      const skill = {
        name: 'six-step-method',
        kind: 'methodology' as const,
        produces: 'scene-design',
        allowedTools: ['scene_graph_update'],
      };

      // Variant 1: parallel [skill, skill_resource_read] emitted as two separate sibling role="tool" messages
      const parallelReadAssistant: SessionMessage = {
        id: 'a-b4-read',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-b4-skill', name: 'skill', arguments: '{"name":"six-step-method"}' },
          {
            id: 'tc-b4-read',
            name: 'skill_resource_read',
            arguments: '{"skill":"six-step-method","path":"references/guide.md"}',
          },
        ],
        createdAt: 1,
      };
      const skillToolMsg: SessionMessage = {
        id: 't-b4-skill',
        role: 'tool',
        content: '# Skill: six-step-method',
        createdAt: 2,
        toolResults: [
          {
            toolCallId: 'tc-b4-skill',
            toolName: 'skill',
            output: '# Skill: six-step-method',
            metadata: { activeSkill: skill },
          },
        ],
      };
      const siblingReadToolMsg: SessionMessage = {
        id: 't-b4-read',
        role: 'tool',
        content: 'guide contents',
        createdAt: 3,
        toolResults: [
          {
            toolCallId: 'tc-b4-read',
            toolName: 'skill_resource_read',
            output: 'guide contents',
          },
        ],
      };
      const compactedAskCall: SessionMessage = {
        id: 'a-b4-ask-compacted',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'tc-b4-ask-compacted',
            name: 'ask_author',
            arguments: '{"question":"场景核心障碍？"}',
          },
        ],
        createdAt: 4,
      };
      const compactedAskRes = makeAskAuthorMsg('b4-ask-compacted', 'candidate');
      const tailUser: SessionMessage = {
        id: 'u-b4-tail',
        role: 'user',
        content: '继续下一步',
        createdAt: 10,
      };

      const reconciledRead = preserveActiveMethodologyAcrossCompaction({
        preCompactMessages: [
          parallelReadAssistant,
          skillToolMsg,
          siblingReadToolMsg,
          compactedAskCall,
          compactedAskRes,
          tailUser,
        ],
        retained: [parallelReadAssistant, skillToolMsg, siblingReadToolMsg, tailUser],
        preCompactMethodology: skill,
      });

      const readIntegrity = enforceToolPairIntegrity(reconciledRead);
      expect(readIntegrity.evicted).toEqual([]);
      expect(readIntegrity.retained).toHaveLength(reconciledRead.length);
      const readKeepAliveIdx = reconciledRead.findIndex(
        (m) => parseActiveMethodologyKeepAliveNote(m) !== undefined,
      );
      expect(readKeepAliveIdx).toBe(3); // Strictly after siblingReadToolMsg at index 2!
      expect(reconciledRead[2]?.id).toBe('t-b4-read');
      expect(resolveActiveSkillLayers(reconciledRead).methodology?.skill.name).toBe(
        'six-step-method',
      );
      expect(countMethodologyAnsweredAskAuthors(reconciledRead)).toBe(1);
      expect(countAnsweredAskAuthors(reconciledRead)).toBe(1);

      // Variant 2: parallel [skill, ask_author] emitted as two separate sibling role="tool" messages
      const parallelAskAssistant: SessionMessage = {
        id: 'a-b4-ask-batch',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-b4-skill2', name: 'skill', arguments: '{"name":"six-step-method"}' },
          { id: 'tc-b4-ask1', name: 'ask_author', arguments: '{"question":"第一步？"}' },
        ],
        createdAt: 1,
      };
      const skillToolMsg2: SessionMessage = {
        id: 't-b4-skill2',
        role: 'tool',
        content: '# Skill: six-step-method',
        createdAt: 2,
        toolResults: [
          {
            toolCallId: 'tc-b4-skill2',
            toolName: 'skill',
            output: '# Skill: six-step-method',
            metadata: { activeSkill: skill },
          },
        ],
      };
      const siblingAsk1ToolMsg = makeAskAuthorMsg('b4-ask1', 'candidate');
      const ask2Call: SessionMessage = {
        id: 'a-b4-ask2',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-b4-ask2', name: 'ask_author', arguments: '{"question":"第二步？"}' }],
        createdAt: 4,
      };
      const ask2Res = makeAskAuthorMsg('b4-ask2', 'write');
      const ask3Call: SessionMessage = {
        id: 'a-b4-ask3',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-b4-ask3', name: 'ask_author', arguments: '{"question":"第三步？"}' }],
        createdAt: 6,
      };
      const ask3Res = makeAskAuthorMsg('b4-ask3', 'candidate');

      const preCompactAsk = [
        parallelAskAssistant,
        skillToolMsg2,
        siblingAsk1ToolMsg,
        ask2Call,
        ask2Res,
        ask3Call,
        ask3Res,
      ];
      expect(countMethodologyAnsweredAskAuthors(preCompactAsk)).toBe(3);

      const reconciledAsk = preserveActiveMethodologyAcrossCompaction({
        preCompactMessages: preCompactAsk,
        retained: [parallelAskAssistant, skillToolMsg2, siblingAsk1ToolMsg, ask3Call, ask3Res],
        preCompactMethodology: skill,
      });

      const askIntegrity = enforceToolPairIntegrity(reconciledAsk);
      expect(askIntegrity.evicted).toEqual([]);
      expect(askIntegrity.retained).toHaveLength(reconciledAsk.length);
      const askKeepAliveIdx = reconciledAsk.findIndex(
        (m) => parseActiveMethodologyKeepAliveNote(m) !== undefined,
      );
      expect(askKeepAliveIdx).toBe(3); // After siblingAsk1ToolMsg (index 2), before ask3Call (index 4)
      expect(reconciledAsk[2]?.id).toBe(siblingAsk1ToolMsg.id);
      expect(reconciledAsk[4]?.id).toBe('a-b4-ask3');
      expect(resolveActiveSkillLayers(reconciledAsk).methodology?.skill.name).toBe(
        'six-step-method',
      );
      expect(countMethodologyAnsweredAskAuthors(reconciledAsk)).toBe(3);
      expect(countAnsweredAskAuthors(reconciledAsk)).toBe(3);
    });
  });

  // ── P1-3, P1-4, P1-9, P1-5, P2-1, #672 ─────────────────────────────────────

  describe('P1-3 / P1-4 / P1-9 / P1-5 / P2-1 / #672 invariants', () => {
    it('P1-3: buildInteractionCapabilitySegment routes both Wave 8 twin skills with anti-false-trigger guardrails', () => {
      const segment = buildInteractionCapabilitySegment(false);
      expect(segment).toContain('`narrative-depth-architect`');
      expect(segment).toContain('`scene-storycraft-director`');
      expect(segment).toContain('作者偏好直觉/轻松日常');
    });

    it('P1-4 & P1-9: skill_resource_list and skill_resource_read are permanent Level-1 resident tools within 64 KiB budget', () => {
      expect(RESIDENT_LEVEL1_TOOL_IDS).toContain('skill_resource_list');
      expect(RESIDENT_LEVEL1_TOOL_IDS).toContain('skill_resource_read');
      expect(getToolDisclosureThreshold('skill_resource_list')).toBe(0);
      expect(getToolDisclosureThreshold('skill_resource_read')).toBe(0);

      const surface = buildProgressiveMcpToolSurface(registry.all());
      expect(surface.withinBudget).toBe(true);
      expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
      const names = new Set(surface.entries.map((entry) => entry.name));
      expect(names.has('skill_resource_list')).toBe(true);
      expect(names.has('skill_resource_read')).toBe(true);
    });

    it('P1-5: end_methodology returns exitedKind="overlay" + restoration notice when popping over methodology, and exitedKind="methodology" when exiting methodology itself', async () => {
      const projectPath = makeTempDir('closure-p15-');
      const session = createSession({ projectPath, agentName: 'writer' });
      addMessage(
        session.id,
        makeSkillResultMsg('m1', {
          name: 'character-architect',
          kind: 'methodology',
          produces: 'character-design',
        }),
      );
      addMessage(
        session.id,
        makeSkillResultMsg('o1', {
          name: 'character-naming',
          allowedTools: ['asset_cards_update'],
        }),
      );

      // First end_methodology pops overlay and restores underlying methodology
      const firstEnd = await endMethodologyTool.execute(
        {},
        {
          sessionId: session.id,
          projectPath,
          abort: new AbortController().signal,
        },
      );
      expect(firstEnd.metadata?.exitedKind).toBe('overlay');
      expect(firstEnd.metadata?.restoredMethodology).toBe('character-architect');
      expect(firstEnd.output).toContain('自动恢复底层方法论');
      expect(firstEnd.output).toContain('character-architect');
      expect(firstEnd.output).toContain('尚未回到普通自由对话模式');

      addMessage(session.id, {
        id: 'end-1',
        role: 'tool',
        content: firstEnd.output,
        createdAt: Date.now(),
        toolResults: [
          {
            toolCallId: 'tc-e1',
            toolName: 'end_methodology',
            output: firstEnd.output,
            metadata: firstEnd.metadata,
          },
        ],
      });
      expect(resolveActiveSkillLayers(session.messages).methodology?.skill.name).toBe(
        'character-architect',
      );
      expect(resolveActiveSkillLayers(session.messages).overlay).toBeUndefined();

      // Second end_methodology exits underlying methodology itself
      const secondEnd = await endMethodologyTool.execute(
        {},
        {
          sessionId: session.id,
          projectPath,
          abort: new AbortController().signal,
        },
      );
      expect(secondEnd.metadata?.exitedKind).toBe('methodology');
      expect(secondEnd.output).toContain('本会话回到普通对话模式');
    });

    it('P2-1: clearActiveSkill persists activeSkillCleared: true on toolResult.metadata so cold restart never resurrects cleared overlay', () => {
      const messages: SessionMessage[] = [
        makeSkillResultMsg('m1', {
          name: 'four-causes-method',
          kind: 'methodology',
          produces: 'story-premise',
        }),
        makeSkillResultMsg('o1', { name: 'narrative-depth-architect' }),
      ];
      expect(clearActiveSkill(messages, { onlyNonMethodology: true })).toBe(true);
      expect(messages[1].toolResults?.[0].metadata?.activeSkillCleared).toBe(true);

      // Deep JSON round-trip simulates cold restart with brand-new object identities (zero WeakMap hits)
      const coldReloaded = JSON.parse(JSON.stringify(messages)) as SessionMessage[];
      const layers = resolveActiveSkillLayers(coldReloaded);
      expect(layers.overlay).toBeUndefined();
      expect(layers.methodology?.skill.name).toBe('four-causes-method');
    });

    it('#672 P1-2: all 5 SessionPermissionMode states (incl. discussion & execution) survive parsing/normalization without Fail-Open drop', async () => {
      const projectPath = makeTempDir('closure-672-perm-');
      for (const perm of ['discussion', 'execution', 'readonly', 'suggest', 'auto'] as const) {
        expect(
          readActiveSkillMetadata({ activeSkill: { name: 's', permission: perm } })?.permission,
        ).toBe(perm);
        const parsed = parseSkillFile(
          `---\nname: s-${perm}\npermission: ${perm}\n---\nbody`,
          `/tmp/s-${perm}/SKILL.md`,
        );
        expect(parsed?.permission).toBe(perm);
        const normalized = normalizeSkill({
          format: 'directory',
          name: `s-${perm}`,
          location: '/tmp',
          entryPath: '/tmp/SKILL.md',
          prompt: 'body',
          permission: perm,
        });
        expect(normalized.permission).toBe(perm);

        const manifestPath = path.join(projectPath, `manifest-${perm}.json`);
        writeFileSync(
          manifestPath,
          JSON.stringify({ name: `m-${perm}`, permission: perm, prompt: 'body' }),
          'utf-8',
        );
        const loaded = await loadManifestSkill(manifestPath);
        expect(loaded.permission).toBe(perm);
      }

      // Invalid permission values are still discarded
      expect(
        readActiveSkillMetadata({ activeSkill: { name: 's', permission: 'admin' } })?.permission,
      ).toBeUndefined();
      expect(
        parseSkillFile('---\nname: bad\npermission: superuser\n---\nbody', '/tmp/bad/SKILL.md')
          ?.permission,
      ).toBeUndefined();

      // Critical Fail-Closed check: permission: discussion in an execution session blocks writes (no Fail-Open!)
      expect(() =>
        assertToolAllowed({
          toolName: 'asset_cards_update',
          sessionMode: 'execution',
          activeSkillPermission: 'discussion',
        }),
      ).toThrow(/authorized execution scope/i);
    });
  });

  // ── Bonus: buildSkillCatalog finds bundled skills cleanly ──────────────────
  it('buildSkillCatalog parses permission: discussion on project custom skills cleanly', async () => {
    const projectPath = makeTempDir('closure-672-catalog-');
    const dir = path.join(projectPath, '.closure', 'skills', 'discuss-only-skill');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'SKILL.md'),
      '---\nname: discuss-only-skill\npermission: discussion\ndescription: 只讨论不落盘\n---\n# 讨论技能',
      'utf-8',
    );
    const catalog = await buildSkillCatalog(projectPath);
    const skill = catalog.byName.get('discuss-only-skill');
    expect(skill?.permission).toBe('discussion');
  });
});
