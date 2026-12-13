import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  ALL_DEEP_INQUIRY_TOOL_IDS,
  DEEP_INQUIRY_COMMAND_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  type LeaderMilestoneEventKind,
} from '@closure/shared-contracts';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  DEEP_INQUIRY_FOLLOWUP_AUTO_EXPAND_TOOL_IDS,
  RESIDENT_LEVEL1_TOOL_IDS,
  buildProgressiveMcpToolSurface,
  getToolDisclosureThreshold,
  inferAutoExpandedDisclosureTools,
} from '../src/tool/progressiveDisclosure';
import { READ_TOOLS, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { sanitizeConsultationChildTools } from '../src/tool/chain-consultation-tools';
import { BRIDGE_TOOL_FACE_PARITY } from '../src/agent/bridgeExecutor';
import { DEFAULT_CLOSURE_PROMPT } from '../src/runtime/workflow/systemPrompt';
import {
  LEADER_HIGH_FREQ_LEVEL2_GROUPS,
  LEADER_RESIDENT_LEVEL1_TOOL_IDS,
  buildLeaderHighFrequencyToolMap,
} from '../src/runtime/workflow/roleToolGuides';
import { buildLeaderMilestoneDedupeKey } from '../src/runtime/workflow/childAndBgRuntime';
import {
  buildSessionStateSnapshot,
  registerLiveInquiryTreeProvider,
} from '../src/runtime/workflow/sessionStateNote';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import type { LiveInquiryTreeBriefSummary } from '../src/runtime/workflow/types';
import type { RuntimeStreamEvent, SessionState } from '../src/types';

function makeMinimalSession(overrides: Partial<SessionState> = {}): SessionState {
  const now = Date.now();
  return {
    id: 'sess-w18b-1',
    projectId: 'proj-w18b',
    projectPath: '/tmp/nonexistent-w18b-project',
    title: 'Wave 18B Test Session',
    status: 'active',
    permissionMode: 'execution',
    messages: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  registerLiveInquiryTreeProvider(null);
});

describe('Wave 18B — Leader 4 Command Tools, Policy & MCP Budget Invariants', () => {
  it('registers all 4 Leader command tools at Level-2 while keeping Level-1 resident tools strictly at 30 (< 64 KiB)', () => {
    registerBuiltinTools();

    expect(RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
    expect(LEADER_RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);

    for (const toolId of DEEP_INQUIRY_COMMAND_TOOL_IDS) {
      const def = registry.getPublic(toolId);
      expect(def, `${toolId} must be registered in ToolRegistry`).toBeDefined();
      expect(getToolDisclosureThreshold(toolId)).toBe(1);
      expect(RESIDENT_LEVEL1_TOOL_IDS.includes(toolId as never)).toBe(false);
      expect(DEEP_INQUIRY_FOLLOWUP_AUTO_EXPAND_TOOL_IDS).toContain(toolId);
      expect(BRIDGE_TOOL_FACE_PARITY).toContain(toolId);
    }

    // Never leak into Wave 6 6 readonly facades or READ_TOOLS
    for (const toolId of DEEP_INQUIRY_COMMAND_TOOL_IDS) {
      expect((UNIFIED_RETRIEVAL_TOOL_IDS as readonly string[]).includes(toolId)).toBe(false);
      expect(READ_TOOLS.has(toolId)).toBe(false);
    }

    // Resident Level-1 schema JSON bytes remain strictly under 64 KiB
    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.residentCount).toBe(30);
    expect(surface.withinBudget).toBe(true);
    expect(surface.residentBytes).toBeLessThan(64 * 1024);
  });

  it('auto-expands the 4 command tools on Deep Inquiry follow-up intents', () => {
    const expanded = inferAutoExpandedDisclosureTools({
      userText: '请帮我调整深度推演节点方向并拍板裁决这个缺口',
    });
    for (const toolId of DEEP_INQUIRY_COMMAND_TOOL_IDS) {
      expect(expanded).toContain(toolId);
    }
  });

  it('enforces READONLY_FORBIDDEN_TOOLS and child-session isolation on all 4 command tools', () => {
    registerBuiltinTools();
    const allTools = registry.all();

    // Readonly session mode blocks all 4 command tools
    const readonlyFiltered = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'readonly',
      sessionRole: 'primary',
    }).map((t) => t.id);
    for (const toolId of DEEP_INQUIRY_COMMAND_TOOL_IDS) {
      expect(readonlyFiltered).not.toContain(toolId);
    }

    // Active readonly skill overlay also blocks all 4 command tools
    const skillReadonlyFiltered = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'execution',
      sessionRole: 'primary',
      activeSkillPermission: 'readonly',
    }).map((t) => t.id);
    for (const toolId of DEEP_INQUIRY_COMMAND_TOOL_IDS) {
      expect(skillReadonlyFiltered).not.toContain(toolId);
    }

    // Child workflow sessions cannot invoke any of the 7 Deep Inquiry tools
    const childFiltered = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'execution',
      sessionRole: 'child',
    }).map((t) => t.id);
    for (const toolId of ALL_DEEP_INQUIRY_TOOL_IDS) {
      expect(childFiltered).not.toContain(toolId);
    }

    // P2-3: chapter-chain consultation child sanitizer also blocks ALL_DEEP_INQUIRY_TOOL_IDS
    const sanitizedConsultTools = sanitizeConsultationChildTools([
      'recall_story',
      ...ALL_DEEP_INQUIRY_TOOL_IDS,
    ]);
    expect(sanitizedConsultTools).toEqual(['recall_story']);

    // Execution primary sessions allow the 4 command tools
    const executionFiltered = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'execution',
      sessionRole: 'primary',
    }).map((t) => t.id);
    for (const toolId of DEEP_INQUIRY_COMMAND_TOOL_IDS) {
      expect(executionFiltered).toContain(toolId);
    }
  });
});

describe('Wave 18B — Leader Candid & Non-Coercive Discipline Prompting', () => {
  it('encodes candid-once, non-coercive, canonical ruling discipline and all 4 command tools in systemPrompt & roleToolGuides', () => {
    expect(DEFAULT_CLOSURE_PROMPT).toContain('deep_inquiry_steer');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('deep_inquiry_plan_change');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('deep_inquiry_decide');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('deep_inquiry_control');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('坦诚评价、不强迫');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('只坦诚、精炼地指出一次关键风险与备选建议');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('绝不说教');
    expect(DEFAULT_CLOSURE_PROMPT).toContain('canonical ruling');

    const cocreationGroup = LEADER_HIGH_FREQ_LEVEL2_GROUPS.find((g) => g.domain === 'cocreation');
    expect(cocreationGroup).toBeDefined();
    const cocreationToolIds = cocreationGroup!.tools.map((t) => t.id);
    for (const toolId of DEEP_INQUIRY_COMMAND_TOOL_IDS) {
      expect(cocreationToolIds).toContain(toolId);
    }

    const toolMapText = buildLeaderHighFrequencyToolMap();
    expect(toolMapText).toContain('deep_inquiry_decide');
    expect(toolMapText).toContain('canonical ruling');
  });
});

describe('Wave 18B — Leader 5 Real-Time Milestone Bus & Strict Deduplication', () => {
  it('builds deterministic (runId, eventKind, nodeId, revision) dedupe keys', () => {
    const k1 = buildLeaderMilestoneDedupeKey({
      runId: 'run-42',
      eventKind: 'awaiting_author_focus',
      nodeId: 'node-7',
      revision: 3,
    });
    const k2 = buildLeaderMilestoneDedupeKey({
      runId: 'run-42',
      eventKind: 'awaiting_author_focus',
      nodeId: 'node-7',
      revision: 3,
    });
    const k3 = buildLeaderMilestoneDedupeKey({
      runId: 'run-42',
      eventKind: 'awaiting_author_focus',
      nodeId: 'node-7',
      revision: 4,
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).toBe('deep-inquiry:awaiting_author_focus:run-42:node-7:rev3');
  });

  it('routes all 5 milestone event kinds with dedup and anti-spam digest_queue handling', async () => {
    const emitted: RuntimeStreamEvent[] = [];
    const runtime = createWorkflowRuntime({
      onRuntimeEvent: (_sessionId, ev) => emitted.push(ev),
    });

    const session = runtime.createSession({
      projectId: 'proj-w18b',
      projectPath: '/tmp/nonexistent-w18b-project',
      title: 'Milestone Bus Test',
    });
    const kinds: LeaderMilestoneEventKind[] = [
      'node_completed_digest',
      'awaiting_author_focus',
      'contradiction_critical',
      'budget_or_error_alert',
      'run_completed',
    ];

    for (const kind of kinds) {
      const dedupeKey = buildLeaderMilestoneDedupeKey({
        runId: 'run-m1',
        eventKind: kind,
        nodeId: 'node-1',
        revision: 1,
      });
      // First delivery should emit inquiry_milestone
      await runtime.notifyLeaderEvent(session.id, {
        kind: 'bg_completed_event',
        userContent: `Summary for ${kind}`,
        dedupeKey,
        notifyMode: kind === 'node_completed_digest' ? 'digest_queue' : 'wake',
        milestone: {
          runId: 'run-m1',
          eventKind: kind,
          nodeId: 'node-1',
          revision: 1,
          dedupeKey,
          title: `Milestone ${kind}`,
          digest: `Digest for ${kind}`,
          createdAtMs: Date.now(),
        },
      });

      // Exact duplicate (same runId, eventKind, nodeId, revision) MUST be dropped
      await runtime.notifyLeaderEvent(session.id, {
        kind: 'bg_completed_event',
        userContent: `Duplicate summary for ${kind}`,
        dedupeKey,
        notifyMode: kind === 'node_completed_digest' ? 'digest_queue' : 'wake',
        milestone: {
          runId: 'run-m1',
          eventKind: kind,
          nodeId: 'node-1',
          revision: 1,
          dedupeKey,
          title: `Milestone ${kind} duplicate`,
          digest: `Duplicate digest`,
          createdAtMs: Date.now(),
        },
      });
    }

    const milestoneEvents = emitted.filter((ev) => ev.type === 'inquiry_milestone');
    expect(milestoneEvents).toHaveLength(5);
    expect(
      milestoneEvents.map(
        (ev) => (ev as Extract<RuntimeStreamEvent, { type: 'inquiry_milestone' }>).data.eventKind,
      ),
    ).toEqual(kinds);
  });
});

describe('Wave 18B — sessionStateNote Living Gap Tree Tail Projection (Zero Prefix Cache Busting)', () => {
  it('omits Living Gap Tree section when no active runs exist', () => {
    const session = makeMinimalSession();
    const emptyNote = buildSessionStateSnapshot({ session });
    expect(emptyNote).not.toContain('活跃深度创作');
  });

  it('projects compact Living Gap Tree state into the tail note without mutating static prefix', () => {
    const session = makeMinimalSession();
    const staticPrefixBefore = DEFAULT_CLOSURE_PROMPT;

    const treeSummary: LiveInquiryTreeBriefSummary = {
      activeRunCount: 1,
      runs: [
        {
          runId: 'run-tree-1',
          title: '北境蒸汽税改深研',
          status: 'awaiting-author',
          executionMode: 'guided_per_level',
          currentMaxDepthReached: 2,
          maxDepth: 5,
          completedNodes: 3,
          totalNodes: 5,
          activeNodes: 1,
          awaitingPrompts: [
            {
              nodeId: 'node-tax-1',
              title: '税权归属分支',
              realDepth: 2,
              kind: 'author_focus',
              summary: '北境税权归属教会还是领主？',
            },
          ],
          topOpenGap: '寒冬蒸汽矿脉补给缺口未闭环',
          decidedConstraints: ['原典北境铁律不可违背'],
        },
      ],
    };

    const snapshot = buildSessionStateSnapshot({
      session,
      liveInquiryTreeSummary: {
        ...treeSummary,
        readingGraph: {
          totalSessions: 2,
          totalTurns: 5,
          summaryLines: [
            '- 《北境蒸汽法典》(`read-1`, active)：3 节点 / 2 边 / 2 活跃分支 (fork:2) · 透镜[财政/制度]',
          ],
        },
      },
    });

    expect(snapshot).toContain('北境蒸汽税改深研');
    expect(snapshot).toContain('北境税权归属教会还是领主？');
    expect(snapshot).toContain('寒冬蒸汽矿脉补给缺口未闭环');
    expect(snapshot).toContain('原典北境铁律不可违背');
    expect(snapshot).toContain('活跃共读 · Reading DAG 图谱摘要');
    expect(snapshot).toContain('《北境蒸汽法典》');
    expect(snapshot).toContain('fork:2');
    // Static prompt prefix remains 100% untouched
    expect(DEFAULT_CLOSURE_PROMPT).toBe(staticPrefixBefore);
  });

  it('registers live inquiry tree provider via WorkflowRuntimeOptions', () => {
    const provider = vi.fn(() => null);
    createWorkflowRuntime({
      getLiveInquiryTreeSummary: provider,
    });
    // Provider registration is pure synchronous wiring without invoking DB eagerly
    expect(provider).not.toHaveBeenCalled();
  });
});
