import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UNIFIED_RETRIEVAL_TOOL_IDS } from '@closure/shared-contracts';
import { registerBuiltinTools } from '../src/tool/builtin';
import { DEEP_INQUIRY_BRANCH_TOOL_IDS } from '../src/tool/deep-inquiry-tools';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { registry } from '../src/tool/registry';
import {
  DEEP_INQUIRY_FOLLOWUP_AUTO_EXPAND_TOOL_IDS,
  RESIDENT_LEVEL1_TOOL_IDS,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  buildProgressiveMcpToolSurface,
  classifyDisclosureDomain,
  getToolDisclosureThreshold,
  inferAutoExpandedDisclosureTools,
} from '../src/tool/progressiveDisclosure';
import {
  READONLY_FORBIDDEN_TOOLS,
  READ_TOOLS,
  assertToolAllowed,
  classifyTool,
  filterToolsForPolicy,
  isDeepInquiryTool,
} from '../src/runtime/toolPolicy';
import { sanitizeConsultationChildTools } from '../src/tool/chain-consultation-tools';
import { DEFAULT_CLOSURE_PROMPT } from '../src/runtime/workflow/systemPrompt';
import {
  LEADER_HIGH_FREQ_LEVEL2_GROUPS,
  LEADER_RESIDENT_LEVEL1_TOOL_IDS,
  buildLeaderHighFrequencyToolMap,
} from '../src/runtime/workflow/roleToolGuides';
import {
  buildSessionStateSnapshot,
  registerPendingInquiryBranchesProvider,
  type PendingInquiryBranchSummary,
} from '../src/runtime/workflow/sessionStateNote';
import type { SessionState } from '../src/types';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  const now = Date.now();
  return {
    id: 'sess-w20b-1',
    projectId: 'proj-w20b',
    projectPath: '/tmp/nonexistent-w20b-project',
    title: 'Wave 20B Branch Policy Session',
    status: 'active',
    permissionMode: 'execution',
    messages: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Wave 20B — DeepInquiry Shadow Branch Tools Registration, L1 Budget & Policy', () => {
  beforeEach(() => {
    registerBuiltinTools();
  });

  afterEach(() => {
    registerPendingInquiryBranchesProvider(null);
  });

  it('registers deep_inquiry_merge and deep_inquiry_discard_branch as L2 deferred tools with flat Draft-7 schemas and keeps L1 strictly 30 (< 64 KiB)', () => {
    expect([...DEEP_INQUIRY_BRANCH_TOOL_IDS]).toEqual([
      'deep_inquiry_merge',
      'deep_inquiry_discard_branch',
    ]);
    expect(RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
    expect(LEADER_RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);

    for (const toolId of DEEP_INQUIRY_BRANCH_TOOL_IDS) {
      const def = registry.getPublic(toolId);
      expect(def, `${toolId} must be publicly registered`).toBeDefined();
      expect(getToolDisclosureThreshold(toolId)).toBe(1);
      expect(classifyDisclosureDomain(toolId)).toBe('cocreation');
      expect(RESIDENT_LEVEL1_TOOL_IDS.includes(toolId as never)).toBe(false);
      expect(DEEP_INQUIRY_FOLLOWUP_AUTO_EXPAND_TOOL_IDS).toContain(toolId);
      expect((UNIFIED_RETRIEVAL_TOOL_IDS as readonly string[]).includes(toolId)).toBe(false);
      expect(READ_TOOLS.has(toolId)).toBe(false);

      const schema = toolInputJsonSchema(def!.parameters);
      expect(schema.type).toBe('object');
      expect(schema.allOf).toBeUndefined();
      expect(schema.properties).toHaveProperty('runId');
    }

    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.residentCount).toBe(30);
    expect(surface.withinBudget).toBe(true);
    expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(surface.entries.some((e) => e.name === 'deep_inquiry_merge')).toBe(false);
    expect(surface.entries.some((e) => e.name === 'deep_inquiry_discard_branch')).toBe(false);
  });

  it('auto-expands deep_inquiry_merge and deep_inquiry_discard_branch on branch merge/discard follow-up intent', () => {
    const zhExpanded = inferAutoExpandedDisclosureTools({
      userText: '帮我查看深度推演的影子分支并把结果合并分支到主线',
    });
    expect(zhExpanded).toContain('deep_inquiry_merge');
    expect(zhExpanded).toContain('deep_inquiry_discard_branch');

    const enExpanded = inferAutoExpandedDisclosureTools({
      userText: 'Please merge branch or discard branch from the deep inquiry run',
    });
    expect(enExpanded).toContain('deep_inquiry_merge');
    expect(enExpanded).toContain('deep_inquiry_discard_branch');
  });

  it('enforces WRITE_TOOLS, READONLY_FORBIDDEN_TOOLS, and child/chapter-chain isolation on both branch tools', () => {
    const allTools = registry.all();

    for (const toolId of DEEP_INQUIRY_BRANCH_TOOL_IDS) {
      expect(classifyTool(toolId)).toBe('write');
      expect(READONLY_FORBIDDEN_TOOLS.has(toolId)).toBe(true);
      expect(isDeepInquiryTool(toolId)).toBe(true);

      expect(() =>
        assertToolAllowed({ toolName: toolId, sessionMode: 'readonly', sessionRole: 'primary' }),
      ).toThrow(/forbidden in readonly mode/);
      expect(() =>
        assertToolAllowed({ toolName: toolId, sessionMode: 'discussion', sessionRole: 'primary' }),
      ).toThrow(/requires an authorized execution scope/);
      expect(() =>
        assertToolAllowed({ toolName: toolId, sessionMode: 'suggest', sessionRole: 'primary' }),
      ).toThrow(/requires an authorized execution scope/);
      expect(() =>
        assertToolAllowed({ toolName: toolId, sessionMode: 'execution', sessionRole: 'child' }),
      ).toThrow(/restricted to primary leader dialogue surface/);
      expect(() =>
        assertToolAllowed({
          toolName: toolId,
          sessionMode: 'auto',
          sessionRole: 'primary',
          workflowId: 'chapter-chain',
        }),
      ).toThrow(/restricted to primary leader dialogue surface/);
      expect(() =>
        assertToolAllowed({
          toolName: toolId,
          sessionMode: 'auto',
          sessionRole: 'primary',
          workflowId: 'chapter-chain-writer',
        }),
      ).toThrow(/restricted to primary leader dialogue surface/);
      expect(() =>
        assertToolAllowed({ toolName: toolId, sessionMode: 'execution', sessionRole: 'primary' }),
      ).not.toThrow();
      expect(() =>
        assertToolAllowed({ toolName: toolId, sessionMode: 'auto', sessionRole: 'primary' }),
      ).not.toThrow();
    }

    const readonlyIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'readonly',
      sessionRole: 'primary',
    }).map((t) => t.id);
    const childIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'auto',
      sessionRole: 'child',
    }).map((t) => t.id);
    const chainIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'auto',
      sessionRole: 'primary',
      workflowId: 'chapter-chain',
    }).map((t) => t.id);
    const execIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'execution',
      sessionRole: 'primary',
    }).map((t) => t.id);

    for (const toolId of DEEP_INQUIRY_BRANCH_TOOL_IDS) {
      expect(readonlyIds).not.toContain(toolId);
      expect(childIds).not.toContain(toolId);
      expect(chainIds).not.toContain(toolId);
      expect(execIds).toContain(toolId);
    }

    expect(
      sanitizeConsultationChildTools([
        'recall_story',
        'deep_inquiry_merge',
        'deep_inquiry_discard_branch',
      ]),
    ).toEqual(['recall_story']);
  });

  it('documents both tools in roleToolGuides with zero ghost tool names', () => {
    const cocreationGroup = LEADER_HIGH_FREQ_LEVEL2_GROUPS.find((g) => g.domain === 'cocreation');
    expect(cocreationGroup).toBeDefined();
    const cocreationIds = cocreationGroup!.tools.map((t) => t.id);
    expect(cocreationIds).toContain('deep_inquiry_merge');
    expect(cocreationIds).toContain('deep_inquiry_discard_branch');

    // Zero ghost tool names across ALL curated L2 groups
    for (const group of LEADER_HIGH_FREQ_LEVEL2_GROUPS) {
      for (const item of group.tools) {
        expect(
          registry.getPublic(item.id),
          `ghost tool in roleToolGuides: ${item.id}`,
        ).toBeDefined();
      }
    }

    const mapText = buildLeaderHighFrequencyToolMap();
    expect(mapText).toContain('deep_inquiry_merge');
    expect(mapText).toContain('deep_inquiry_discard_branch');
    // Wave B slimming keeps tool IDs in the static system map and full purpose copy in LEADER_HIGH_FREQ_LEVEL2_GROUPS
    const mergeEntry = cocreationGroup!.tools.find((t) => t.id === 'deep_inquiry_merge');
    expect(mergeEntry?.purpose).toContain('影子分支（di/<runId>）');
    expect(mergeEntry?.purpose).toContain('selection.resolutions');
  });

  it('surfaces compact ready_clean and ready_conflict pending branch statuses in tail sessionStateNote without mutating static prefix', () => {
    const session = makeSession();
    const staticPrefixBefore = DEFAULT_CLOSURE_PROMPT;

    const emptySnapshot = buildSessionStateSnapshot({ session });
    expect(emptySnapshot).not.toContain('待合并深度推演影子分支');

    const pendingBranches: PendingInquiryBranchSummary[] = [
      {
        runId: 'inq-clean-01',
        title: '北境政体深研',
        branchName: 'di/inq-clean-01',
        mergeStatus: 'ready_clean',
        conflictCount: 0,
        changedFileCount: 3,
      },
      {
        runId: 'inq-conflict-02',
        title: '角色秘密线重排',
        branchName: 'di/inq-conflict-02',
        mergeStatus: 'ready_conflict',
        conflictCount: 2,
        lockedConflictCount: 1,
        changedFileCount: 2,
      },
      {
        runId: 'inq-active-03',
        title: '仍在运行中',
        branchName: 'di/inq-active-03',
        mergeStatus: 'active',
        conflictCount: 0,
      },
    ];

    const snapshot = buildSessionStateSnapshot({
      session,
      pendingInquiryBranches: pendingBranches,
    });

    expect(snapshot).toContain('待合并深度推演影子分支');
    expect(snapshot).toContain('runId=inq-clean-01');
    expect(snapshot).toContain('branch=di/inq-clean-01');
    expect(snapshot).toContain('status=ready_clean');
    expect(snapshot).toContain('runId=inq-conflict-02');
    expect(snapshot).toContain('branch=di/inq-conflict-02');
    expect(snapshot).toContain('status=ready_conflict');
    expect(snapshot).toContain('冲突=2(锁定1)');
    expect(snapshot).not.toContain('inq-active-03');

    // Static system prompt prefix remains 100% untouched (zero prefix cache busting)
    expect(DEFAULT_CLOSURE_PROMPT).toBe(staticPrefixBefore);
  });
});
