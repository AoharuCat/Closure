import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  LEGACY_SCATTERED_READ_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
} from '@closure/shared-contracts';
import {
  M2_STRICT_ONESHOT_ROLES,
  M2_ZERO_TOOL_ISOLATED_ROLES,
} from '../src/agent/agentDefinitions';
import { closeDb } from '../src/agent/persistence';
import { registerBuiltinTools } from '../src/tool/builtin';
import { RESIDENT_LEVEL1_TOOL_IDS } from '../src/tool/progressiveDisclosure';
import { registry } from '../src/tool/registry';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { buildMainRunConfig, buildRuntimeSystemPrompt } from '../src/runtime/workflow/systemPrompt';
import {
  SPECIALIST_TOOL_GUIDE_MARKER,
  buildSpecialistRoleToolGuide,
  isZeroToolGuideRole,
} from '../src/runtime/workflow/roleToolGuides';
import {
  LEADER_HIGH_FREQ_LEVEL2_GROUPS,
  LEADER_RESIDENT_LEVEL1_TOOL_IDS,
  LEADER_TOOL_MAP_MARKER,
  buildLeaderHighFrequencyToolMap,
} from '../src/runtime/workflow/leaderToolMapData';
import {
  injectNativeLoopRoleToolGuide,
  requireNativeAgentLoopSession,
  type NativeAgentLoopSession,
} from '../src/nodes/native-agent-loop';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { SessionState, ToolDefinition } from '../src/types';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = path.resolve(__dirname, '..', 'prompts');

function makeSession(projectPath: string, overrides?: Partial<SessionState>): SessionState {
  return {
    id: 'role-guide-test-session',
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

function makeMockTool(id: string): ToolDefinition {
  return {
    id,
    description: `Mock tool ${id}`,
    parameters: z.object({}),
    execute: async () => ({ title: id, output: 'ok', metadata: { ok: true } }),
  };
}

describe('Role-Aligned Tool Prompt Guides & YAML Hygiene Contract', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      closeDb(dir);
      rmBestEffort(dir);
    }
    vi.restoreAllMocks();
  });

  it('1. Leader static high-frequency tool map covers all 27 resident tools + 8 deferred domains with zero ghost or retired tools', () => {
    const map1 = buildLeaderHighFrequencyToolMap();
    const map2 = buildLeaderHighFrequencyToolMap();
    // Deterministic static output for zero prefix-cache churn
    expect(map1).toBe(map2);
    expect(map1).toContain(LEADER_TOOL_MAP_MARKER);

    // Must use real `web_fetch` ID, never non-existent `fetch_url`
    expect(map1).toContain('`web_fetch`');
    expect(map1).not.toContain('fetch_url');

    // Must explicitly guide targeted `discover_tools({ toolIds: [...] })` and ban blind `domain: "all"` scans
    expect(map1).toContain('discover_tools({ toolIds:');
    expect(map1).toContain('discover_tools({ domain: "all" })');
    // Must include protocol-agnostic batch-parallel, subagent-restraint, full-scenario derivative inquiry & cache pool reuse
    expect(map1).toContain('批次并行与防碎步');
    expect(map1).toContain('克制派发轻量级子代理');
    expect(map1).toContain('原典全量摸排');
    expect(map1).toContain('考据缓存池');
    expect(map1).toContain('promote_research_cache');

    // Every single resident and Level-2 tool ID in the map must be a genuine registered public tool
    const allPublicIds = new Set(registry.ids());
    const legacySet = new Set<string>(LEGACY_SCATTERED_READ_TOOL_IDS);

    expect(LEADER_RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
    expect([...LEADER_RESIDENT_LEVEL1_TOOL_IDS].sort()).toEqual(
      [...RESIDENT_LEVEL1_TOOL_IDS].sort(),
    );
    for (const id of LEADER_RESIDENT_LEVEL1_TOOL_IDS) {
      expect(allPublicIds.has(id), `resident tool "${id}" must exist in public ToolRegistry`).toBe(
        true,
      );
      expect(
        legacySet.has(id),
        `resident tool "${id}" must not be a retired legacy read tool`,
      ).toBe(false);
      expect(map1, `Leader tool map must document resident tool "${id}"`).toContain(`\`${id}\``);
    }

    const level2Ids = LEADER_HIGH_FREQ_LEVEL2_GROUPS.flatMap((g) => g.tools.map((t) => t.id));
    expect(level2Ids.length).toBeGreaterThan(60);
    for (const id of level2Ids) {
      expect(allPublicIds.has(id), `Level-2 tool "${id}" must exist in public ToolRegistry`).toBe(
        true,
      );
      expect(legacySet.has(id), `Level-2 tool "${id}" must not be a retired legacy read tool`).toBe(
        false,
      );
      expect(map1, `Leader tool map must document Level-2 tool "${id}"`).toContain(`\`${id}\``);
    }
  });

  it('2. buildMainRunConfig injects Leader tool map before capabilitySegment (preserving capabilityOnly) and keeps buildRuntimeSystemPrompt clean for child agents', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-leader-toolmap-'));
    tempDirs.push(projectPath);

    const session = makeSession(projectPath, { agentName: 'writer', creationMode: false });
    const mainConfig = await buildMainRunConfig(session, [], { skills: [], byName: new Map() });
    const runtimePrompt = await buildRuntimeSystemPrompt(session, [], {
      skills: [],
      byName: new Map(),
    });

    expect(mainConfig.systemPrompt).toContain(LEADER_TOOL_MAP_MARKER);
    expect(mainConfig.systemPrompt).toContain('Batch independent read-only calls');
    expect(mainConfig.systemPrompt).toContain('Direct lookups vs. specialist planner dispatch');
    expect(mainConfig.systemPrompt).toContain('dispatch_asset_architect');
    expect(runtimePrompt).not.toContain(LEADER_TOOL_MAP_MARKER);
    expect(runtimePrompt).toContain('Batch independent read-only calls');

    // capabilityOnly anchor: last `---` segment (when no methodology/questioning active) MUST remain Interaction Mode
    const lastSegment = mainConfig.systemPrompt.split('\n\n---\n').pop() ?? '';
    expect(lastSegment).toContain('## Interaction Mode');
    expect(lastSegment).not.toContain(LEADER_TOOL_MAP_MARKER);
  });

  it('3. strict oneshot roles, zero-tool isolated roles, summarizer, and empty availableToolIds ALWAYS return empty string (zero injection)', () => {
    const forbiddenRoles: string[] = [
      ...M2_STRICT_ONESHOT_ROLES,
      ...M2_ZERO_TOOL_ISOLATED_ROLES,
      'decon/p4Style',
      'decon/p1Extract',
      'style-analyzer-custom',
      'world-extractor-physical',
      'world-extractor-social',
      'event-extractor-physical',
      'search-boost-summarizer-agent',
      'search-boost-summarizer',
    ];

    for (const role of forbiddenRoles) {
      expect(isZeroToolGuideRole(role), `${role} must be classified as zero-tool guide role`).toBe(
        true,
      );
      // Even if a caller erroneously passes tools, guide MUST force empty string
      expect(
        buildSpecialistRoleToolGuide({
          role,
          availableToolIds: ['recall_story', 'web_search', 'write_chapter'],
        }),
        `${role} must return empty string even with non-empty availableToolIds`,
      ).toBe('');
    }

    // Any normal specialist with empty availableToolIds also returns empty string
    for (const role of [
      'researcher-agent',
      'story-planner-agent',
      'director-agent',
      'council-member-agent',
      'draft-writer-agent',
    ]) {
      expect(buildSpecialistRoleToolGuide({ role, availableToolIds: [] })).toBe('');
    }
  });

  it('4. buildSpecialistRoleToolGuide strictly intersects with availableToolIds (zero ghost tools across all specialist categories)', () => {
    // 4a. Researcher: gets only mounted web/wiki/doc/facade tools, forbids writes & CLI built-in search
    const researcherGuide = buildSpecialistRoleToolGuide({
      role: 'researcher-agent',
      availableToolIds: ['web_search', 'wiki_search', 'web_fetch', 'recall_story'],
    });
    expect(researcherGuide).toContain(SPECIALIST_TOOL_GUIDE_MARKER);
    expect(researcherGuide).toContain('`web_search`');
    expect(researcherGuide).toContain('`wiki_search`');
    expect(researcherGuide).toContain('`web_fetch`');
    expect(researcherGuide).toContain('`recall_story`');
    expect(researcherGuide).toContain('CLI 内置搜索');
    // Unmounted tools MUST NOT appear as bullet items
    expect(researcherGuide).not.toContain('- `render_page`');
    expect(researcherGuide).not.toContain('- `parse_document`');
    expect(researcherGuide).not.toContain('- `browser_start`');
    expect(researcherGuide).not.toContain('fetch_url');

    // 4b. SearchBoost searcher
    const sbGuide = buildSpecialistRoleToolGuide({
      role: 'search-boost-searcher-agent',
      availableToolIds: ['web_search', 'web_fetch'],
    });
    expect(sbGuide).toContain('`web_search`');
    expect(sbGuide).toContain('`web_fetch`');
    expect(sbGuide).not.toContain('- `wiki_search`');
    expect(sbGuide).not.toContain('- `browser_start`');

    // 4c. Story planner in discussion mode (write tools withheld -> MUST NOT list write tools)
    const plannerReadonlyGuide = buildSpecialistRoleToolGuide({
      role: 'story-planner-agent',
      availableToolIds: [...UNIFIED_RETRIEVAL_TOOL_IDS, 'assess_visual_opportunities'],
    });
    expect(plannerReadonlyGuide).toContain('- `inspect_plot`');
    expect(plannerReadonlyGuide).toContain('- `assess_visual_opportunities`');
    expect(plannerReadonlyGuide).not.toContain('- `outline_update`');
    expect(plannerReadonlyGuide).not.toContain('- `scene_graph_update`');

    // 4d. Story planner in execution mode (write tools mounted -> lists them)
    const plannerExecGuide = buildSpecialistRoleToolGuide({
      role: 'story-planner-agent',
      availableToolIds: ['outline_update', 'scene_graph_update', ...UNIFIED_RETRIEVAL_TOOL_IDS],
    });
    expect(plannerExecGuide).toContain('- `outline_update`');
    expect(plannerExecGuide).toContain('- `scene_graph_update`');

    // 4e. Director without write tools vs with write tools
    const directorReadonly = buildSpecialistRoleToolGuide({
      role: 'director-agent',
      availableToolIds: ['inspect_world', 'inspect_plot'],
    });
    expect(directorReadonly).toContain('- `inspect_world`');
    expect(directorReadonly).not.toContain('- `info_release_map_update`');
    expect(directorReadonly).not.toContain('- `emotion_curve_update`');

    // 4f. Council / Multi-review / Brief-reviewer / Revision-optimizer / Completeness-verify (M2 readonly)
    for (const role of [
      'council-member-agent',
      'multi-review-agent',
      'brief-reviewer-agent',
      'revision-optimizer-agent',
      'completeness-verify-agent',
    ]) {
      const guide = buildSpecialistRoleToolGuide({
        role,
        availableToolIds: ['recall_story', 'read_chapters', 'query_world_tables'],
      });
      expect(guide).toContain(SPECIALIST_TOOL_GUIDE_MARKER);
      expect(guide).toContain('- `recall_story`');
      expect(guide).toContain('- `read_chapters`');
      expect(guide).toContain('- `query_world_tables`');
      expect(guide).not.toContain('- `inspect_atlas`');
      expect(guide).not.toContain('- `write_chapter`');
      expect(guide).toContain('严禁');
      expect(guide).toContain('效率纪律：多个彼此独立的只读查询/检索/读取应在同一轮并行合并发出');
    }
  });

  it('5. childAndBgRuntime injects intersection-filtered guide for tool-bearing children and zero guide for oneshot/isolated children', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-child-guide-'));
    tempDirs.push(projectPath);

    const capturedSystems = new Map<string, string>();
    const generate = vi.fn<GenerateFn>(async () => ({ content: '{}', finishReason: 'stop' }));
    const ports = scriptedNativePorts(generate);
    const origRunChild = ports.runNativeChild;
    ports.runNativeChild = vi.fn(async (input) => {
      capturedSystems.set(input.role, input.systemPrompt);
      return origRunChild(input);
    });
    ports.runNativeOneShot = vi.fn(async (input) => {
      capturedSystems.set(input.source, input.systemPrompt);
      return { content: '{}', nativeEntryId: 'oneshot-mock-1' };
    });

    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const parent = runtime.createSession({ agentName: 'leader', projectPath, mode: 'discussion' });

    // 5a. researcher-agent gets researcher tool guide with ONLY mounted tools
    await runtime.runAgentWithExplicitSystem(
      parent.id,
      'researcher-agent',
      { brief: '查证中世纪盔甲重量' },
      { allowedTools: ['web_search', 'web_fetch', 'recall_story'] },
    );
    const researcherSys = capturedSystems.get('researcher-agent') ?? '';
    expect(researcherSys).toContain(SPECIALIST_TOOL_GUIDE_MARKER);
    expect(researcherSys).toContain('- `web_search`');
    expect(researcherSys).toContain('- `web_fetch`');
    expect(researcherSys).toContain('- `recall_story`');
    expect(researcherSys).not.toContain('- `render_page`');
    expect(researcherSys).not.toContain(LEADER_TOOL_MAP_MARKER);

    // 5b. story-planner-agent in discussion mode: write tools filtered out -> zero ghost write tool bullets
    await runtime.runAgentWithExplicitSystem(
      parent.id,
      'story-planner-agent',
      { requirement: '规划第一卷骨架' },
      { allowedTools: ['outline_update', 'scene_graph_update', 'inspect_plot', 'recall_story'] },
    );
    const plannerSys = capturedSystems.get('story-planner-agent') ?? '';
    expect(plannerSys).toContain(SPECIALIST_TOOL_GUIDE_MARKER);
    expect(plannerSys).toContain('- `inspect_plot`');
    expect(plannerSys).toContain('- `recall_story`');
    expect(plannerSys).not.toContain('- `outline_update`');
    expect(plannerSys).not.toContain('- `scene_graph_update`');

    // 5c. adjudicator-agent, style-analyzer-agent, search-boost-summarizer-agent, reader-audit -> ZERO guide injection
    for (const zeroRole of [
      'adjudicator-agent',
      'style-analyzer-agent',
      'search-boost-summarizer-agent',
      'reader-audit',
    ]) {
      await runtime.runAgentWithExplicitSystem(
        parent.id,
        zeroRole,
        { brief: 'test' },
        { allowedTools: ['recall_story', 'web_search'] },
      );
      const sys = capturedSystems.get(zeroRole) ?? '';
      expect(sys, `${zeroRole} must NOT receive specialist tool guide`).not.toContain(
        SPECIALIST_TOOL_GUIDE_MARKER,
      );
    }

    // 5d. runSubagent (runChildAgent path): normal role receives policy-filtered guide, strict oneshot receives zero guide
    await runtime.runSubagent(parent.id, 'ripple-diagnosis-agent', '诊断改动波及面');
    const rippleSys = capturedSystems.get('ripple-diagnosis-agent') ?? '';
    expect(rippleSys).toContain(SPECIALIST_TOOL_GUIDE_MARKER);
    expect(rippleSys).toContain('- `inspect_world`');
    expect(rippleSys).not.toContain('- `chapter_write`');

    await runtime.runSubagent(parent.id, 'route-agent', '路由决策');
    const routeSys = capturedSystems.get('route-agent') ?? '';
    expect(routeSys).not.toContain(SPECIALIST_TOOL_GUIDE_MARKER);
  });

  it('6. requireNativeAgentLoopSession injects role-aligned M2 tool guide for writer and verify lanes idempotently', async () => {
    const seenPrompts: string[] = [];
    const baseSession: NativeAgentLoopSession = {
      loop(args) {
        seenPrompts.push(args.systemPrompt);
        return async () => ({
          status: 'stopped',
          content: 'ok',
          messages: [],
          rounds: 1,
        });
      },
    };

    const writerSession = await requireNativeAgentLoopSession(async () => baseSession, {
      lane: 'writer',
      modelRefs: [undefined],
    });
    const writerLoop = writerSession.loop({
      role: 'writer-selfcheck',
      phase: 'verification',
      stopMarker: '<DONE>',
      systemPrompt: 'base writer prompt',
      tools: [
        makeMockTool('recall_story'),
        makeMockTool('read_chapters'),
        makeMockTool('consult_plot_council'),
      ],
      stablePrefix: [],
      budget: 5,
    });
    await writerLoop({ userPrompt: 'go' });
    expect(seenPrompts[0]).toContain(SPECIALIST_TOOL_GUIDE_MARKER);
    expect(seenPrompts[0]).toContain('- `recall_story`');
    expect(seenPrompts[0]).toContain('- `read_chapters`');
    expect(seenPrompts[0]).toContain('- `consult_plot_council`');
    expect(seenPrompts[0]).not.toContain('- `request_deep_research`');

    // Idempotent: re-injecting on already-annotated prompt does not duplicate
    const doubled = injectNativeLoopRoleToolGuide({
      lane: 'writer',
      role: 'writer-draft',
      systemPrompt: seenPrompts[0]!,
      tools: [makeMockTool('recall_story')],
    });
    expect(doubled).toBe(seenPrompts[0]);

    // Verify lane maps to retrieval-agent
    const verifySession = await requireNativeAgentLoopSession(async () => baseSession, {
      lane: 'verify',
      modelRefs: [undefined],
    });
    verifySession.loop({
      role: 'writer-selfcheck',
      stopMarker: '<VERIFIED>',
      systemPrompt: 'base verifier prompt',
      tools: [makeMockTool('recall_story'), makeMockTool('search_craft')],
      stablePrefix: [],
      budget: 5,
    });
    expect(seenPrompts[1]).toContain(SPECIALIST_TOOL_GUIDE_MARKER);
    expect(seenPrompts[1]).toContain('出发核查员');
    expect(seenPrompts[1]).toContain('- `recall_story`');
    expect(seenPrompts[1]).toContain('- `search_craft`');
    expect(seenPrompts[1]).not.toContain('- `consult_plot_council`');
  });

  it('7. all apps/desktop/agent/prompts/*.yaml parse cleanly and contain zero retired legacy read tool names or fetch_url ghost alias', () => {
    const yamlFiles = readdirSync(PROMPTS_DIR)
      .filter((name) => name.endsWith('.yaml'))
      .sort();
    expect(yamlFiles.length).toBeGreaterThanOrEqual(30);

    // Exclude bare English word `search` (used as normal English prose verb/noun in search-boost prompts);
    // all 37 snake_case retired legacy read tool IDs must have ZERO occurrences across all YAML prompts.
    const retiredToolIds = LEGACY_SCATTERED_READ_TOOL_IDS.filter((id) => id !== 'search');
    const retiredRe = new RegExp(`\\b(?:${retiredToolIds.join('|')})\\b`, 'g');

    for (const fileName of yamlFiles) {
      const raw = readFileSync(path.join(PROMPTS_DIR, fileName), 'utf8');
      const bomStripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = yaml.parse(bomStripped) as Record<string, unknown>;
      expect(parsed && typeof parsed === 'object', `${fileName} must parse as YAML object`).toBe(
        true,
      );
      expect(
        typeof parsed.system === 'string' && parsed.system.trim().length > 0,
        `${fileName} must have non-empty system prompt`,
      ).toBe(true);

      const promptBody = `${String(parsed.system ?? '')}\n${String(parsed.user ?? '')}`;
      const retiredMatches = promptBody.match(retiredRe) ?? [];
      expect(
        retiredMatches,
        `${fileName} contains retired legacy read tool IDs: ${retiredMatches.join(', ')}`,
      ).toEqual([]);
      expect(promptBody, `${fileName} must not contain ghost alias fetch_url`).not.toContain(
        'fetch_url',
      );
    }
  });
});
