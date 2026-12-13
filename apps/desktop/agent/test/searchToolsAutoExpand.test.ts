import { beforeEach, describe, expect, it } from 'vitest';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  COMPACT_GUIDED_PARAM_KEYS,
  DEEP_INQUIRY_FOLLOWUP_AUTO_EXPAND_TOOL_IDS,
  RESIDENT_HIGH_FREQUENCY_TOOL_IDS,
  RESIDENT_LEVEL1_TOOL_IDS,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  TOOL_DISCOVERY_ALIASES,
  WEB_RESEARCH_AUTO_EXPAND_TOOL_IDS,
  WORLD_TABLES_SCHEMA_AUTO_EXPAND_TOOL_IDS,
  buildProgressiveMcpToolSurface,
  clearExpandedToolsForSession,
  compactResidentJsonSchema,
  expandDeferredToolsForSession,
  getToolDisclosureThreshold,
  inferAutoExpandedDisclosureTools,
  listDeferredDomainCatalog,
  measureMcpToolSchemaBytes,
  resolveProgressiveSessionToolDefinitions,
} from '../src/tool/progressiveDisclosure';
import { filterToolsForPolicy } from '../src/runtime/toolPolicy';

const CJK_RE = /[\u4e00-\u9fff]/;

const PROMOTED_HIGH_FREQ_TOOLS = [
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'analyze_image',
  'query_world_tables',
  'card_schema_read',
  'workbench_write_draft',
  'workbench_read_draft',
  'workbench_discover_drafts',
  'skill',
  'skill_resource_list',
  'skill_resource_read',
  'deep_inquiry_start',
  'deep_inquiry_read',
  'card_board_dispatch',
  'card_board_consult',
] as const;

describe('Closure search/research tool promotion & turn-entry auto-expansion', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    clearExpandedToolsForSession();
  });

  it('promotes all 19 high-frequency readonly/paired tools into Level-1 (30 total) within 64 KiB budget with pure English schemas and guided pagination/focus descriptions', () => {
    expect(RESIDENT_HIGH_FREQUENCY_TOOL_IDS).toEqual(PROMOTED_HIGH_FREQ_TOOLS);
    expect(RESIDENT_LEVEL1_TOOL_IDS).toHaveLength(30);
    expect(RESIDENT_MCP_SCHEMA_BUDGET_BYTES).toBeGreaterThanOrEqual(64_000);

    for (const id of PROMOTED_HIGH_FREQ_TOOLS) {
      expect(registry.getPublic(id), `${id} must be registered in public registry`).toBeDefined();
      expect(getToolDisclosureThreshold(id), `${id} must be Level-1 resident`).toBe(0);
    }

    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.withinBudget).toBe(true);
    expect(surface.residentCount).toBe(30);
    expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(measureMcpToolSchemaBytes(surface.entries)).toBeLessThan(
      RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
    );

    const residentNames = new Set(surface.entries.map((entry) => entry.name));
    for (const id of PROMOTED_HIGH_FREQ_TOOLS) {
      expect(residentNames.has(id)).toBe(true);
    }
    for (const entry of surface.entries) {
      expect(
        entry.description,
        `${entry.name} resident description must be pure English`,
      ).not.toMatch(CJK_RE);
      expect(
        JSON.stringify(entry.inputSchema),
        `${entry.name} resident schema must have no CJK`,
      ).not.toMatch(CJK_RE);
    }

    // Guided pagination/focus/refresh/range parameter descriptions are NEVER stripped
    const requiredGuidedKeys = [
      'offset',
      'focus',
      'maxChars',
      'refresh',
      'site',
      'materialPath',
      'pageRange',
      'head',
      'tail',
      'offsetChar',
      'limitChar',
    ] as const;
    for (const key of requiredGuidedKeys) {
      expect(
        COMPACT_GUIDED_PARAM_KEYS.has(key),
        `${key} must be in COMPACT_GUIDED_PARAM_KEYS`,
      ).toBe(true);
    }
    const syntheticSchema = {
      type: 'object',
      properties: Object.fromEntries(
        requiredGuidedKeys.map((key) => [
          key,
          { type: 'string', description: `Detailed guidance for ${key} parameter` },
        ]),
      ),
    };
    const compacted = compactResidentJsonSchema(syntheticSchema);
    const compactedProps = compacted.properties as Record<string, { description?: string }>;
    for (const key of requiredGuidedKeys) {
      expect(compactedProps[key]?.description, `compacted ${key} must keep description`).toBe(
        `Detailed guidance for ${key} parameter`,
      );
    }
  });

  it('recalls newly promoted & cache-promotion tools via bilingual aliases and auto-expands world-table/schema intents', () => {
    for (const id of [
      'promote_research_cache',
      'parse_document',
      'query_world_tables',
      'card_schema_read',
      'render_page',
      'wiki_read',
      'deep_inquiry_read',
    ]) {
      expect(
        TOOL_DISCOVERY_ALIASES[id],
        `${id} must have bilingual TOOL_DISCOVERY_ALIASES`,
      ).toBeTruthy();
    }

    const allTools = registry.all();
    expect(listDeferredDomainCatalog(allTools, { query: '解析文档' }).map((t) => t.id)).toContain(
      'parse_document',
    );
    expect(listDeferredDomainCatalog(allTools, { query: '数值表' }).map((t) => t.id)).toContain(
      'query_world_tables',
    );
    expect(listDeferredDomainCatalog(allTools, { query: '设定卡结构' }).map((t) => t.id)).toContain(
      'card_schema_read',
    );
    expect(listDeferredDomainCatalog(allTools, { query: '动态网页' }).map((t) => t.id)).toContain(
      'render_page',
    );

    const tableExpanded = inferAutoExpandedDisclosureTools({
      userText: '查一下我们的自定义世界表和设定卡结构',
    });
    for (const id of WORLD_TABLES_SCHEMA_AUTO_EXPAND_TOOL_IDS) {
      expect(tableExpanded).toContain(id);
    }
    const cacheExpanded = inferAutoExpandedDisclosureTools({
      userText: '把考据缓存转正存入材料库并解析这份 PDF',
    });
    expect(cacheExpanded).toContain('promote_research_cache');
    expect(cacheExpanded).toContain('parse_document');
  });

  it('auto-expands Closure unified web/wiki/research tools on Chinese and English research intents', () => {
    const positivePrompts = [
      '你能先上网查一下 Wiki 吗？我想先深度研究一下切入点',
      '帮我联网搜一下萌娘百科的原典设定集',
      '请查证一下维基百科上关于维多利亚蒸汽机车的年代',
      '帮我考据一下这个历史人物的生平资料',
      'Please fact-check https://en.wikipedia.org/wiki/Steam_locomotive',
      'Can you search the web and look up Fandom lore for this arc?',
    ];

    for (const userText of positivePrompts) {
      const expanded = inferAutoExpandedDisclosureTools({ userText });
      for (const expectedId of WEB_RESEARCH_AUTO_EXPAND_TOOL_IDS) {
        expect(expanded, `prompt "${userText}" should auto-expand ${expectedId}`).toContain(
          expectedId,
        );
      }
    }
  });

  it('auto-expands deep inquiry & card board follow-up tools on follow-up intent and stays quiet on ordinary prose turns', () => {
    const deepInquiryPrompts = [
      '把刚才的深度推演报告读出来给我看',
      '帮我应用推演方案并追问子卡细节',
      'Inspect the deep_inquiry result and card_board follow-up',
    ];
    for (const userText of deepInquiryPrompts) {
      const expanded = inferAutoExpandedDisclosureTools({ userText });
      for (const expectedId of DEEP_INQUIRY_FOLLOWUP_AUTO_EXPAND_TOOL_IDS) {
        expect(expanded, `prompt "${userText}" should auto-expand ${expectedId}`).toContain(
          expectedId,
        );
      }
    }

    expect(inferAutoExpandedDisclosureTools({ userText: '帮我润色第三章结尾的心理描写' })).toEqual(
      [],
    );
    expect(
      inferAutoExpandedDisclosureTools({ userText: '继续写下一段对话，节奏紧凑一点' }),
    ).toEqual([]);
  });

  it('still respects toolPolicy filtering after auto-expansion (never grants write or chain-only tools out of scope)', () => {
    const sid = 'sess-search-policy-guard';
    const expanded = inferAutoExpandedDisclosureTools({
      userText: '帮我上网查一下 Wiki 顺便应用推演方案',
    });
    expandDeferredToolsForSession(sid, expanded);

    const discussionAllowed = filterToolsForPolicy({
      tools: registry.all(),
      sessionMode: 'discussion',
      sessionRole: 'primary',
    });
    const discussionVisible = resolveProgressiveSessionToolDefinitions(discussionAllowed, {
      sessionId: sid,
    }).map((t) => t.id);

    // Read-only research tools remain available in discussion mode
    expect(discussionVisible).toContain('web_search');
    expect(discussionVisible).toContain('wiki_search');
    expect(discussionVisible).toContain('wiki_read');
    expect(discussionVisible).toContain('web_fetch');
    expect(discussionVisible).toContain('dispatch_researcher');
    expect(discussionVisible).toContain('deep_inquiry_read');
    expect(discussionVisible).toContain('card_board_consult');

    // Wave 6B: read-only deep_inquiry_start is allowed in discussion mode; write-gated deep_inquiry_apply remains blocked
    expect(discussionVisible).toContain('deep_inquiry_start');
    expect(discussionVisible).not.toContain('deep_inquiry_apply');

    // Child workflow roles must never receive deep_inquiry or chain-only tools outside allowed chain workflows
    const childAllowed = filterToolsForPolicy({
      tools: registry.all(),
      sessionMode: 'execution',
      sessionRole: 'child',
    });
    const childVisible = resolveProgressiveSessionToolDefinitions(childAllowed, {
      sessionId: sid,
    }).map((t) => t.id);
    expect(childVisible).not.toContain('deep_inquiry_start');
    expect(childVisible).not.toContain('deep_inquiry_apply');
    expect(childVisible).not.toContain('request_deep_research');
  });
});
