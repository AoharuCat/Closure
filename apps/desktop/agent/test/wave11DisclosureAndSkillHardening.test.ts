import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { executeGrantedTool } from '../src/gateway/dispatch';
import { buildDeepInquiryProtocolSegment } from '../src/inquiry/proposalDetector';
import {
  ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS,
  METHODOLOGY_AUTO_PINNED_TOOL_IDS,
  buildActiveSkillPinnedToolIds,
} from '../src/runtime/activeSkillState';
import { filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { projectToolSpecForNative } from '../src/runtime/workflow';
import {
  COLD_START_BASE_TOOLS,
  COLD_START_SKILL_BODY_MAX_CHARS,
  buildColdStartGuidanceBlock,
  stripSkillFrontmatter,
} from '../src/runtime/workflow/coldStartRouting';
import { buildSkillCatalog } from '../src/skill/catalog';
import { registerBuiltinTools } from '../src/tool/builtin';
import {
  RESIDENT_HIGH_FREQUENCY_TOOL_IDS,
  RESIDENT_LEVEL1_TOOL_IDS,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  buildProgressiveMcpToolSurface,
  clearExpandedToolsForSession,
  discoverToolsTool,
  getToolDisclosureThreshold,
} from '../src/tool/progressiveDisclosure';
import { registry } from '../src/tool/registry';
import type { ToolContext } from '../src/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COLD_START_THOROUGH_SKILL_PATH = path.resolve(
  __dirname,
  '../../client/shell/resources/skills/cold-start-thorough/SKILL.md',
);

describe('Wave 11 Track 1: Progressive Disclosure, Cold-Start Routing, Skill Pinning & Proposal Guardrails', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    clearExpandedToolsForSession();
  });

  it('1. workbench_discover_drafts is Level-1 resident and in COLD_START_BASE_TOOLS while staying within 64 KiB budget', () => {
    expect(RESIDENT_HIGH_FREQUENCY_TOOL_IDS).toContain('workbench_discover_drafts');
    expect(RESIDENT_LEVEL1_TOOL_IDS).toContain('workbench_discover_drafts');
    expect(COLD_START_BASE_TOOLS).toContain('workbench_discover_drafts');
    expect(getToolDisclosureThreshold('workbench_discover_drafts')).toBe(0);

    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.withinBudget).toBe(true);
    expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(surface.entries.some((e) => e.name === 'workbench_discover_drafts')).toBe(true);
  });

  it('2. discover_tools with toolIds and omitted domain does NOT dump the full 127-tool catalog (direct execute & gateway dispatch)', async () => {
    const ctx: ToolContext = {
      sessionId: 'sess-w11-discover',
      projectPath: process.cwd(),
      abort: new AbortController().signal,
    };

    // Direct execute with domain === undefined (bypassing Zod parse)
    const directRes = await discoverToolsTool.execute(
      { toolIds: ['workbench_discover_drafts'] } as unknown as Parameters<
        typeof discoverToolsTool.execute
      >[0],
      ctx,
    );
    expect(directRes.metadata?.catalogCount).toBe(0);
    expect(directRes.metadata?.expandedToolIds).toEqual(['workbench_discover_drafts']);
    expect(directRes.output).not.toContain('## Available Tools');
    expect(directRes.output).toContain('## Loaded Tools (1)');
    expect(directRes.output.length).toBeLessThan(4_000);

    // Through gateway executeGrantedTool (applies safeParse defaults for discover_tools)
    const dispatched = await executeGrantedTool({
      toolId: 'discover_tools',
      tool: discoverToolsTool,
      params: { toolIds: ['workbench_discover_drafts'] },
      ctx,
      origin: 'leader',
      sessionMode: 'discussion',
      effectiveMode: 'discussion',
      activeSkillAllowedTools: undefined,
      activeSkillPermission: undefined,
      activeSkillKind: undefined,
    });
    expect(dispatched.metadata?.catalogCount).toBe(0);
    expect(dispatched.metadata?.domain).toBe('all');
    expect(dispatched.output).not.toContain('## Available Tools');
  });

  it('3. projectToolSpecForNative prefers compact resident descriptions to relieve ACP aggressive compaction pressure', () => {
    const presentTool = registry.getPublic('present_result')!;
    const askTool = registry.getPublic('ask_author')!;
    const recallTool = registry.getPublic('recall_story')!;

    const projectedPresent = projectToolSpecForNative(presentTool);
    const projectedAsk = projectToolSpecForNative(askTool);
    const projectedRecall = projectToolSpecForNative(recallTool);

    expect(projectedPresent.description.length).toBeLessThan(presentTool.description.length);
    expect(projectedPresent.description).toContain('awaiting_intent_confirmation');
    expect(projectedPresent.description).toContain('summary is optional');
    expect(projectedAsk.description.length).toBeLessThan(askTool.description.length);
    expect(projectedRecall.description.length).toBeLessThan(recallTool.description.length);
  });

  it('4. buildColdStartGuidanceBlock explicitly forbids re-calling skill(name="cold-start-thorough")', async () => {
    const bundledRoot = path.resolve(__dirname, '../../client/shell/resources/skills');
    const catalog = await buildSkillCatalog(process.cwd(), [bundledRoot]);
    const block = buildColdStartGuidanceBlock({
      preset: 'thorough',
      pipelineStage: {
        stage: 'cold-start',
        facts: {
          coldStart: true,
          outlinePhaseCount: 0,
          sceneNodeCount: 0,
          episodeCount: 0,
        },
      } as Parameters<typeof buildColdStartGuidanceBlock>[0]['pipelineStage'],
      catalog,
      creationMode: false,
      chapterCount: 0,
    });

    expect(block).not.toBeNull();
    expect(block).toContain('本指南已完整预加载');
    expect(block).toContain('严禁再次调用 `skill(name="cold-start-thorough")`');
  });

  it('5. end_methodology is pinned and exposed ONLY for kind==="methodology", never for non-methodology overlays', () => {
    // Auto-pin constants
    expect(ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS).not.toContain('end_methodology');
    expect(METHODOLOGY_AUTO_PINNED_TOOL_IDS).toContain('end_methodology');

    // Non-methodology single-turn overlays must NOT pin end_methodology
    for (const overlayName of [
      'cold-start-thorough',
      'character-naming',
      'narrative-depth-architect',
      'scene-storycraft-director',
      'character-craft-architect',
    ]) {
      const pinned = buildActiveSkillPinnedToolIds({ name: overlayName });
      expect(pinned, `${overlayName} must not pin end_methodology`).not.toContain(
        'end_methodology',
      );
    }

    // Persistent methodology skills MUST pin end_methodology
    const methodPinned = buildActiveSkillPinnedToolIds({
      name: 'four-causes-method',
      kind: 'methodology',
      allowedTools: ['creative_brief_update'],
    });
    expect(methodPinned).toContain('end_methodology');
    expect(methodPinned).toContain('creative_brief_update');

    // Overlay stacked over an underlying methodology MUST also pin end_methodology
    const overlayOverMethodPinned = buildActiveSkillPinnedToolIds(
      { name: 'character-naming', allowedTools: ['asset_cards_update'] },
      { underlyingMethodologyKind: 'methodology' },
    );
    expect(overlayOverMethodPinned).toContain('end_methodology');
    expect(overlayOverMethodPinned).toContain('asset_cards_update');

    // filterToolsForPolicy: non-methodology active skill keeps identical tool manifest (no end_methodology)
    const allTools = registry.all();
    const baselineIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'discussion',
      sessionRole: 'primary',
    }).map((t) => t.id);

    const coldStartOverlayIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'discussion',
      activeSkillName: 'cold-start-thorough',
      sessionRole: 'primary',
    }).map((t) => t.id);

    expect(baselineIds).not.toContain('end_methodology');
    expect(coldStartOverlayIds).not.toContain('end_methodology');
    expect(coldStartOverlayIds).toEqual(baselineIds);

    // Persistent methodology active skill exposes end_methodology
    const methodologyIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'discussion',
      activeSkillName: 'four-causes-method',
      activeSkillKind: 'methodology',
      sessionRole: 'primary',
    }).map((t) => t.id);
    expect(methodologyIds).toContain('end_methodology');

    // Overlay stacked over an underlying methodology keeps end_methodology accessible when caller passes underlyingMethodologyKind
    const stackedOverlayIds = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'discussion',
      activeSkillName: 'character-naming',
      underlyingMethodologyKind: 'methodology',
      sessionRole: 'primary',
    }).map((t) => t.id);
    expect(stackedOverlayIds).toContain('end_methodology');
  });

  it('6. proposalDetector and cold-start-thorough SKILL.md enforce max 1 DEEP_INQUIRY_PROPOSAL per turn and <= 4500 chars', () => {
    const segment = buildDeepInquiryProtocolSegment({ creationMode: false });
    expect(segment).toContain('每轮回复至多输出 1 个 `<DEEP_INQUIRY_PROPOSAL>` 提议块');
    expect(segment).toContain('禁止为相近或拆分的考据/推演主题连发多张卡片');

    const rawSkill = readFileSync(COLD_START_THOROUGH_SKILL_PATH, 'utf-8');
    const body = stripSkillFrontmatter(rawSkill);
    expect(body.length).toBeLessThanOrEqual(COLD_START_SKILL_BODY_MAX_CHARS);
    expect(body).toContain('每轮至多输出 1 个提议块');
    expect(body).toContain('严禁单轮连发多张推演提议卡');
  });
});
