import { describe, expect, it } from 'vitest';
import {
  ALL_CORE_READONLY_TOOL_IDS,
  ALL_WEB_RESEARCH_READONLY_TOOL_IDS,
  INSPECT_PLOT_MODES,
  INSPECT_WORLD_MODES,
  RECALL_STORY_MODES,
  SEARCH_CRAFT_MODES,
} from '@closure/shared-contracts';
import { classifyTool, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { SEARCH_BOOST_TOOLS, createResearchToolBudget } from '../src/tool/searchBoostParallel';
import { WRITER_READONLY_TOOL_IDS } from '../src/nodes/writer-node';
import { MULTI_REVIEW_ALLOWED_TOOLS } from '../src/nodes/multi-review-node';
import { RESEARCHER_ALLOWED_TOOLS } from '../src/tool/dispatch-researcher';
import {
  STORY_PLANNER_ALLOWED_TOOLS,
  EPISODE_PLANNER_ALLOWED_TOOLS,
} from '../src/tool/dispatch-planners';
import { resolveCouncilMemberAllowedTools } from '../src/tool/dispatch-council';

describe('Wave 6B: Agent readonly unblock contracts', () => {
  registerBuiltinTools();

  it('keeps all 13 truly readonly research/analysis tools visible during active skills while write-gating promote_research_cache and deep_inquiry_apply', () => {
    const requiredUnblocked = [
      'web_search',
      'wiki_search',
      'wiki_read',
      'web_fetch',
      'render_page',
      'parse_document',
      'analyze_image',
      'deep_inquiry_start',
      'deep_inquiry_read',
      'card_board_dispatch',
      'card_board_consult',
      'query_world_tables',
      'card_schema_read',
    ];
    const allTools = registry.all();
    const visibleInSkill = filterToolsForPolicy({
      tools: allTools,
      sessionMode: 'discussion',
      activeSkillAllowedTools: ['recall_story', 'inspect_plot'],
    }).map((t) => t.id);

    for (const id of requiredUnblocked) {
      expect(classifyTool(id), `${id} must be classified as read`).toBe('read');
      expect(visibleInSkill, `${id} must remain visible during active skill`).toContain(id);
    }
    expect(classifyTool('deep_inquiry_apply')).toBe('write');
    expect(visibleInSkill).not.toContain('deep_inquiry_apply');
    // Wave 10 S1-P0-3: promote_research_cache writes materials/online/*.md + SQLite, so it MUST be write-gated
    expect(classifyTool('promote_research_cache')).toBe('write');
    expect(visibleInSkill).not.toContain('promote_research_cache');
  });

  it('registers promote_research_cache and full Wave 6B Zod schemas for wiki_read/web_fetch/parse_document/render_page', () => {
    const promote = registry.get('promote_research_cache');
    expect(promote).toBeDefined();
    expect(
      promote!.parameters.safeParse({
        cacheKey: 'wiki:zh.wikipedia.org:test',
        targetName: 'test.md',
      }).success,
    ).toBe(true);

    const wikiRead = registry.get('wiki_read')!;
    expect(
      wikiRead.parameters.safeParse({
        title: '测试词条',
        offset: 1000,
        focus: '历史',
        maxChars: 120000,
        refresh: true,
      }).success,
    ).toBe(true);

    const webFetch = registry.get('web_fetch')!;
    expect(
      webFetch.parameters.safeParse({ url: 'https://example.com', refresh: true, maxChars: 200000 })
        .success,
    ).toBe(true);

    const parseDoc = registry.get('parse_document')!;
    expect(
      parseDoc.parameters.safeParse({
        filePath: 'materials/ref.pdf',
        offset: 500,
        focus: '战役',
        pageRange: '1-5',
      }).success,
    ).toBe(true);

    const renderPage = registry.get('render_page')!;
    expect(
      renderPage.parameters.safeParse({
        url: 'https://example.com',
        offset: 200,
        focus: '目录',
        maxChars: 80000,
      }).success,
    ).toBe(true);
  });

  it('aligns subagent allowlists and SearchBoost managed observation budget accounting', () => {
    for (const toolId of ALL_CORE_READONLY_TOOL_IDS) {
      expect(WRITER_READONLY_TOOL_IDS).toContain(toolId);
      expect(MULTI_REVIEW_ALLOWED_TOOLS).toContain(toolId);
      expect(RESEARCHER_ALLOWED_TOOLS).toContain(toolId);
      expect(STORY_PLANNER_ALLOWED_TOOLS).toContain(toolId);
      expect(EPISODE_PLANNER_ALLOWED_TOOLS).toContain(toolId);
      expect(resolveCouncilMemberAllowedTools('plot')).toContain(toolId);
    }
    for (const webTool of ALL_WEB_RESEARCH_READONLY_TOOL_IDS) {
      expect(RESEARCHER_ALLOWED_TOOLS).toContain(webTool);
      expect(SEARCH_BOOST_TOOLS).toContain(webTool);
    }

    // Managed observations NEVER deduct from web_fetch allowance
    const abort = new AbortController().signal;
    const budget = createResearchToolBudget('fast', abort, Date.now() + 60_000);
    const ctx = { sessionId: 's1', projectPath: 'p', abort };
    budget.beforeExecute('browser_observe', ctx);
    budget.beforeExecute('media_observe', ctx);
    expect(budget.used.web_fetch).toBe(0);
    expect(budget.used.web_search).toBe(0);
    expect(budget.used.managed).toBe(2);

    // Verify shared mode tuples cover all 0.5.0 modes
    expect(RECALL_STORY_MODES).toEqual(
      expect.arrayContaining(['entries', 'relationship_graph', 'materials', 'chapter_archive']),
    );
    expect(INSPECT_WORLD_MODES).toEqual(
      expect.arrayContaining([
        'writing_rules',
        'world_sim',
        'cognition',
        'cognition_graph',
        'info_release',
      ]),
    );
    expect(INSPECT_PLOT_MODES).toEqual(
      expect.arrayContaining(['overview', 'episodes', 'decisions']),
    );
    expect(SEARCH_CRAFT_MODES).toEqual(
      expect.arrayContaining(['all', 'craft', 'terms', 'canon', 'catalog', 'read']),
    );
  });
});
