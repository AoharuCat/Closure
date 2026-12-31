import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NativeDialoguePorts, PiNativeToolSpec } from '@closure/shared-contracts';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  buildProgressiveMcpToolSurface,
  classifyDisclosureDomain,
  clearExpandedToolsForSession,
  getToolDisclosureThreshold,
  inferAutoExpandedDisclosureTools,
  listDeferredDomainCatalog,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  VISUAL_MEDIA_AUTO_EXPAND_TOOL_IDS,
} from '../src/tool/progressiveDisclosure';
import { BRIDGE_TOOL_FACE, BRIDGE_TOOL_FACE_PARITY } from '../src/agent/bridgeExecutor';
import {
  M2_CORE_READONLY_TOOL_IDS,
  M2_STRICT_ONESHOT_ROLES,
  M2_ZERO_TOOL_ISOLATED_ROLES,
} from '../src/agent/agentDefinitions';
import {
  EPISODE_PLANNER_ALLOWED_TOOLS,
  STORY_PLANNER_ALLOWED_TOOLS,
} from '../src/tool/dispatch-planners';
import { RESEARCHER_ALLOWED_TOOLS } from '../src/tool/dispatch-researcher';
import { resolveCouncilMemberAllowedTools } from '../src/tool/dispatch-council';
import { CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS } from '../src/tool/chain-consultation-tools';
import { DEFAULT_CLOSURE_PROMPT } from '../src/runtime/workflow/systemPrompt';
import { buildSessionStateSnapshot } from '../src/runtime/workflow/sessionStateNote';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { classifyTool } from '../src/runtime/toolPolicy';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import type { SessionState } from '../src/types';

const VISUAL_TOOL_IDS = [
  'studio_prompt_edit',
  'assess_visual_opportunities',
  'propose_visual_generation',
  'analyze_image',
] as const;

const createdTempDirs: string[] = [];

function createTempProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-visual-reach-'));
  createdTempDirs.push(dir);
  writeFileSync(
    path.join(dir, 'project.yaml'),
    'title: 视觉可达性契约测试书\ncreative_brief:\n  premise: 测试\n',
    'utf-8',
  );
  return dir;
}

describe('Visual / Image Tools Reachability & Progressive Disclosure Contract (#356)', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    setTaskSlotResolver(() => ({ keyId: 'k-test', modelId: 'm-test' }));
  });

  afterEach(() => {
    setTaskSlotResolver(null);
    while (createdTempDirs.length > 0) {
      const dir = createdTempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });

  it('registers all 4 visual tools in registry, BRIDGE_TOOL_FACE, visual_media Level-2, and keeps Level-1 resident budget < 18 KiB', () => {
    const publicIds = new Set(registry.ids());
    const bridgeFaceSet = new Set(BRIDGE_TOOL_FACE);
    const bridgeParitySet = new Set(BRIDGE_TOOL_FACE_PARITY);

    for (const id of VISUAL_TOOL_IDS) {
      expect(publicIds.has(id)).toBe(true);
      expect(bridgeFaceSet.has(id)).toBe(true);
      expect(bridgeParitySet.has(id)).toBe(true);
      expect(classifyDisclosureDomain(id)).toBe('visual_media');
      // Wave 6B: readonly `analyze_image` is promoted to Level-1 resident (threshold = 0); write/proposal tools stay Level-2.
      expect(getToolDisclosureThreshold(id)).toBe(id === 'analyze_image' ? 0 : 1);
    }

    const sid = 'visual-budget-session';
    clearExpandedToolsForSession(sid);
    const surface = buildProgressiveMcpToolSurface(sid, { tools: registry.all() });
    expect(surface.withinBudget).toBe(true);
    expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(surface.entries.map((e) => e.name)).not.toContain('studio_prompt_edit');
    clearExpandedToolsForSession(sid);
  });

  it('recalls visual tools via Chinese/English discover_tools queries and auto-expands on visual intent or active live studio draft', () => {
    const allTools = registry.all();

    const byPrompt = listDeferredDomainCatalog(allTools, { query: '提示词' }).map((t) => t.id);
    const byStyle = listDeferredDomainCatalog(allTools, { query: '画风' }).map((t) => t.id);
    const byIllust = listDeferredDomainCatalog(allTools, { query: '配图' }).map((t) => t.id);
    const byCover = listDeferredDomainCatalog(allTools, { query: '封面' }).map((t) => t.id);
    const byGen = listDeferredDomainCatalog(allTools, { query: '生图' }).map((t) => t.id);
    const byInspect = listDeferredDomainCatalog(allTools, { query: '看图' }).map((t) => t.id);

    expect(byPrompt).toContain('studio_prompt_edit');
    expect(byStyle).toContain('studio_prompt_edit');
    expect(byIllust).toContain('assess_visual_opportunities');
    expect(byIllust).toContain('propose_visual_generation');
    expect(byCover).toContain('assess_visual_opportunities');
    expect(byCover).toContain('propose_visual_generation');
    expect(byGen).toContain('propose_visual_generation');
    expect(byInspect).toContain('analyze_image');

    expect(
      inferAutoExpandedDisclosureTools({ userText: '帮我改一下生图工作台的提示词和画风' }).sort(),
    ).toEqual([...VISUAL_MEDIA_AUTO_EXPAND_TOOL_IDS].sort());
    expect(
      inferAutoExpandedDisclosureTools({ userText: 'Help refine this illustration prompt' }).sort(),
    ).toEqual([...VISUAL_MEDIA_AUTO_EXPAND_TOOL_IDS].sort());
    expect(
      inferAutoExpandedDisclosureTools({
        userText: '帮我检查第三章伏笔回收',
        hasLiveStudioDraft: false,
      }),
    ).toEqual([]);
    expect(
      inferAutoExpandedDisclosureTools({
        userText: '帮我检查第三章伏笔回收',
        hasLiveStudioDraft: true,
      }),
    ).toEqual(['studio_prompt_edit']);
  });

  it('refreshes resolveTools() inside the SAME Turn 1 after discover_tools expands studio_prompt_edit', async () => {
    const projectPath = createTempProjectDir();
    let initialToolIds: string[] = [];
    let candidateToolIds: string[] = [];
    let refreshedToolIds: string[] = [];

    const mockPorts: NativeDialoguePorts = {
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      runNativeTurn: async (input, executeTool) => {
        initialToolIds = input.tools.map((t: PiNativeToolSpec) => t.id);
        candidateToolIds = (input.toolCandidates ?? []).map((t: PiNativeToolSpec) => t.id);

        const discoverResult = await executeTool({
          callId: 'call-discover-1',
          toolName: 'discover_tools',
          args: { toolIds: ['studio_prompt_edit'] },
          sourceMessageId: 'msg-turn1-step1',
          callIndex: 0,
        });
        expect(discoverResult.isError).toBe(false);

        const nextTools = await input.resolveTools!();
        refreshedToolIds = nextTools.map((t: PiNativeToolSpec) => t.id);

        return { status: 'completed', content: '已展开并确认工具。', committedRounds: 2 };
      },
      runNativeChild: async () => ({ status: 'completed', content: '' }),
      runNativeOneShot: async () => ({ status: 'completed', content: '' }),
      cancelNativeRun: async () => {},
    };

    const runtime = createWorkflowRuntime({
      nativeDialogue: mockPorts,
      getLiveStudioDraftSummary: () => null,
    });
    const session = runtime.createSession({ projectPath, permissionMode: 'execution' });

    try {
      await runtime.streamMessage({
        sessionId: session.id,
        content: '你好，先看看当前设定。',
        abortSignal: new AbortController().signal,
        sendEvent: () => {},
      });

      expect(initialToolIds).toContain('discover_tools');
      expect(initialToolIds).not.toContain('studio_prompt_edit');
      expect(candidateToolIds).toContain('studio_prompt_edit');
      expect(refreshedToolIds).toContain('studio_prompt_edit');
    } finally {
      clearExpandedToolsForSession(session.id);
    }
  });

  it('auto-expands visual tools on Turn 1 for visual intent and injects live studio draft status only when present', async () => {
    const projectPath = createTempProjectDir();
    let observedToolIds: string[] = [];

    const mockPorts: NativeDialoguePorts = {
      isProjectNativeActive: async () => true,
      supportsNativeModel: async () => true,
      runNativeTurn: async (input) => {
        observedToolIds = input.tools.map((t: PiNativeToolSpec) => t.id);
        return { status: 'completed', content: '好的。', committedRounds: 1 };
      },
      runNativeChild: async () => ({ status: 'completed', content: '' }),
      runNativeOneShot: async () => ({ status: 'completed', content: '' }),
      cancelNativeRun: async () => {},
    };

    const runtime = createWorkflowRuntime({
      nativeDialogue: mockPorts,
      getLiveStudioDraftSummary: () => ({
        tabCount: 2,
        activeTabTitle: '雨夜回廊封面',
        lockedStylePackName: '电影赛璐珞',
      }),
    });
    const session = runtime.createSession({ projectPath, permissionMode: 'execution' });

    try {
      await runtime.streamMessage({
        sessionId: session.id,
        content: '帮我微调一下提示词和画风',
        abortSignal: new AbortController().signal,
        sendEvent: () => {},
      });

      for (const id of VISUAL_TOOL_IDS) {
        expect(observedToolIds).toContain(id);
      }

      const stateNotes = session.messages.filter((m) => m.kind === 'session_state_note');
      expect(stateNotes.length).toBeGreaterThan(0);
      const latestNote = stateNotes[stateNotes.length - 1]!.content;
      expect(latestNote).toContain('生图工作台实时草稿');
      expect(latestNote).toContain('雨夜回廊封面');
      expect(latestNote).toContain('电影赛璐珞');
    } finally {
      clearExpandedToolsForSession(session.id);
    }

    const syntheticSession: SessionState = {
      id: 'snap-no-studio',
      projectPath,
      status: 'idle',
      permissionMode: 'execution',
      behaviorMode: 'normal',
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const emptySnapshot = buildSessionStateSnapshot({
      session: syntheticSession,
      liveStudioDraftSummary: null,
    });
    expect(emptySnapshot).not.toContain('生图工作台');

    const activeSnapshot = buildSessionStateSnapshot({
      session: syntheticSession,
      liveStudioDraftSummary: { tabCount: 1, activeTabTitle: '主角立绘A' },
    });
    expect(activeSnapshot).toContain('生图工作台实时草稿');
    expect(activeSnapshot).toContain('主角立绘A');
  });

  it('guides visual tool collaboration in DEFAULT_CLOSURE_PROMPT and enforces sub-role reachability & readonly monotonicity', () => {
    expect(DEFAULT_CLOSURE_PROMPT).toContain('studio_prompt_edit(action="read")');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('assess_visual_opportunities');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('propose_visual_generation');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('analyze_image');

    expect(classifyTool('assess_visual_opportunities')).toBe('read');
    expect(classifyTool('analyze_image')).toBe('read');

    // Planners & researcher allowlists
    expect(STORY_PLANNER_ALLOWED_TOOLS).toContain('assess_visual_opportunities');
    expect(EPISODE_PLANNER_ALLOWED_TOOLS).toContain('assess_visual_opportunities');
    expect(RESEARCHER_ALLOWED_TOOLS).toContain('analyze_image');

    for (const restricted of ['studio_prompt_edit', 'propose_visual_generation']) {
      expect(STORY_PLANNER_ALLOWED_TOOLS).not.toContain(restricted);
      expect(EPISODE_PLANNER_ALLOWED_TOOLS).not.toContain(restricted);
      expect(RESEARCHER_ALLOWED_TOOLS).not.toContain(restricted);
      expect(M2_CORE_READONLY_TOOL_IDS).not.toContain(restricted);
      expect(CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS).not.toContain(restricted);
      expect(resolveCouncilMemberAllowedTools('world-lore')).not.toContain(restricted);
      expect(resolveCouncilMemberAllowedTools('plot-tension')).not.toContain(restricted);
    }

    // Zero-tool & strict one-shot invariants remain intact
    expect(M2_ZERO_TOOL_ISOLATED_ROLES).toContain('style-analyzer-agent');
    expect(M2_STRICT_ONESHOT_ROLES).toContain('adjudicator-agent');
    expect(M2_STRICT_ONESHOT_ROLES).toContain('reader-audit-agent');

    // Director & shell M2_READONLY_TOOL_IDS source guards
    const writeChapterSrc = readFileSync(
      path.resolve(__dirname, '../src/tool/writeChapter/directorDispatch.ts'),
      'utf-8',
    );
    expect(writeChapterSrc).toMatch(
      /\.\.\.UNIFIED_RETRIEVAL_TOOL_IDS,\s*'query_world_tables',\s*'card_schema_read',\s*'assess_visual_opportunities',\s*'info_release_map_update',\s*'emotion_curve_update'/,
    );
    expect(writeChapterSrc).toMatch(
      /\.\.\.UNIFIED_RETRIEVAL_TOOL_IDS,\s*'query_world_tables',\s*'card_schema_read',\s*'assess_visual_opportunities',?\s*\]/,
    );

    const checkpointsSrc = readFileSync(
      path.resolve(__dirname, '../src/runtime/workflow/chapterCheckpointsAndOperations.ts'),
      'utf-8',
    );
    expect(checkpointsSrc).toMatch(
      /'info_release_map_update',\s*'emotion_curve_update',\s*'assess_visual_opportunities'/,
    );

    const nativeOpSrc = readFileSync(
      path.resolve(
        __dirname,
        '../../../../packages/pi-runtime-host/src/runtime/piDurable/nativeOperation.ts',
      ),
      'utf-8',
    );
    const m2Match = nativeOpSrc.match(
      /export const M2_READONLY_TOOL_IDS = Object\.freeze\(\[([\s\S]*?)\] as const\);/,
    );
    expect(m2Match).not.toBeNull();
    const m2Body = m2Match![1]!;
    expect(m2Body).toContain("'assess_visual_opportunities'");
    expect(m2Body).not.toContain("'studio_prompt_edit'");
    expect(m2Body).not.toContain("'propose_visual_generation'");
  });
});
