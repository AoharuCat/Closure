import { beforeEach, describe, expect, it } from 'vitest';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  RESIDENT_LEVEL1_TOOL_IDS,
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  buildProgressiveMcpToolSurface,
  clearExpandedToolsForSession,
  discoverToolsTool,
  measureMcpToolSchemaBytes,
} from '../src/tool/progressiveDisclosure';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';

const CJK_RE = /[\u4e00-\u9fff]/;

const FORBIDDEN_INTERNAL_JARGON_RE =
  /\b(?:Wave\s*\d+|W3[AB]|Story\s*\d+(?:\.\d+)?|P[012]-\d+|E[129]|M2|CAS|MIT|Level-[12]|JSON\s*Schema|SQLite|IPC|PiDurable|SDK-NWM|PatchReview|AuditRescue|Zod|0\.5\.0|dogfood)\b|field_metadata/i;

describe('discover_tools clean English output & public tool catalog hygiene', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
    clearExpandedToolsForSession();
  });

  it('keeps all 19 Level-1 resident descriptions and schemas free of CJK/jargon and strictly under 18 KiB', () => {
    const surface = buildProgressiveMcpToolSurface(registry.all());
    expect(surface.withinBudget).toBe(true);
    expect(surface.residentCount).toBe(RESIDENT_LEVEL1_TOOL_IDS.length);
    expect(surface.residentBytes).toBeLessThan(RESIDENT_MCP_SCHEMA_BUDGET_BYTES);
    expect(measureMcpToolSchemaBytes(surface.entries)).toBeLessThan(
      RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
    );

    for (const entry of surface.entries) {
      expect(entry.description, `${entry.name} resident description must have no CJK`).not.toMatch(
        CJK_RE,
      );
      expect(
        entry.description,
        `${entry.name} resident description must have no internal jargon`,
      ).not.toMatch(FORBIDDEN_INTERNAL_JARGON_RE);
      const schemaJson = JSON.stringify(entry.inputSchema);
      expect(schemaJson, `${entry.name} resident inputSchema must have no CJK`).not.toMatch(CJK_RE);
    }
  });

  it('keeps every public tool description in registry.all() clean pure English without internal jargon', () => {
    const publicTools = registry.all();
    expect(publicTools.length).toBeGreaterThan(100);

    for (const tool of publicTools) {
      expect(tool.description, `${tool.id} description must have no CJK`).not.toMatch(CJK_RE);
      expect(tool.description, `${tool.id} description must have no internal jargon`).not.toMatch(
        FORBIDDEN_INTERNAL_JARGON_RE,
      );
    }
  });

  it('returns clean English catalog, loaded tools, rejection notice, and complete metadata from discover_tools', async () => {
    const ctx = {
      sessionId: 'sess-clean-en-1',
      projectPath: 'C:/tmp/proj',
      abort: new AbortController().signal,
    };

    const fullCatalog = await discoverToolsTool.execute({ domain: 'all' }, ctx);
    expect(fullCatalog.title).toBe('discover_tools(all)');
    expect(fullCatalog.output).toContain('## Available Tools (');
    expect(fullCatalog.output).toContain('### Writing & Chapters (writing)');
    expect(fullCatalog.output).not.toMatch(CJK_RE);
    expect(fullCatalog.output).not.toMatch(FORBIDDEN_INTERNAL_JARGON_RE);

    expect(fullCatalog.metadata?.ok).toBe(true);
    expect(fullCatalog.metadata?.query).toBe('');
    const catalogItems = fullCatalog.metadata?.catalogItems as Array<{
      id: string;
      domain: string;
      summary: string;
    }>;
    expect(Array.isArray(catalogItems)).toBe(true);
    expect(catalogItems.length).toBe(fullCatalog.metadata?.catalogCount);
    expect(catalogItems.length).toBeGreaterThan(100);
    for (const item of catalogItems) {
      expect(typeof item.id).toBe('string');
      expect(typeof item.domain).toBe('string');
      expect(typeof item.summary).toBe('string');
      expect(item.summary).not.toMatch(CJK_RE);
      expect(item.summary).not.toMatch(FORBIDDEN_INTERNAL_JARGON_RE);
    }

    const loaded = await discoverToolsTool.execute(
      {
        domain: 'all',
        toolIds: ['studio_prompt_edit', 'draw_variants', 'safe_entity_rename', 'query_story'],
      },
      ctx,
    );
    expect(loaded.title).toBe(
      'discover_tools(studio_prompt_edit, draw_variants, safe_entity_rename)',
    );
    expect(loaded.output).toContain('## Loaded Tools (3)');
    expect(loaded.output).toContain('recall_story');
    expect(loaded.output).not.toMatch(CJK_RE);
    expect(loaded.output).not.toMatch(FORBIDDEN_INTERNAL_JARGON_RE);
    expect(loaded.metadata?.expandedToolIds).toEqual([
      'studio_prompt_edit',
      'draw_variants',
      'safe_entity_rename',
    ]);
    expect(loaded.metadata?.rejectedLegacyIds).toEqual(['query_story']);
  });

  it('preserves Chinese keyword recall for visual_media queries while emitting clean English output', async () => {
    const ctx = {
      sessionId: 'sess-clean-en-zh-query',
      projectPath: 'C:/tmp/proj',
      abort: new AbortController().signal,
    };

    const cases: Array<{ query: string; expectedIds: string[] }> = [
      { query: '画风', expectedIds: ['studio_prompt_edit'] },
      { query: '配图', expectedIds: ['assess_visual_opportunities', 'propose_visual_generation'] },
      { query: '提示词', expectedIds: ['studio_prompt_edit'] },
      { query: '看图', expectedIds: ['analyze_image'] },
      { query: '维基', expectedIds: ['wiki_search', 'wiki_read'] },
      { query: '上网', expectedIds: ['web_search'] },
    ];

    for (const { query, expectedIds } of cases) {
      const res = await discoverToolsTool.execute({ domain: 'all', query }, ctx);
      expect(res.metadata?.ok).toBe(true);
      expect(res.metadata?.query).toBe(query);
      expect(res.output, `query "${query}" output must be pure English`).not.toMatch(CJK_RE);
      expect(res.output, `query "${query}" output must have no internal jargon`).not.toMatch(
        FORBIDDEN_INTERNAL_JARGON_RE,
      );

      const items = (res.metadata?.catalogItems ?? []) as Array<{
        id: string;
        domain: string;
        summary: string;
      }>;
      const foundIds = items.map((item) => item.id);
      for (const expectedId of expectedIds) {
        expect(foundIds, `query "${query}" should recall ${expectedId}`).toContain(expectedId);
      }
    }
  });

  it('caps multi-tool discover_tools(includeSchema=true) responses within budget with valid JSON blocks', async () => {
    const ctx = {
      sessionId: 'sess-budget-cap-1',
      projectPath: 'C:/tmp/proj',
      abort: new AbortController().signal,
    };
    // Select the 6 heaviest registered public tools by raw schema size (reproduces >100KB raw dump).
    const heavyWriteTools = [...registry.all()]
      .map((t) => ({
        id: t.id,
        rawBytes: Buffer.byteLength(JSON.stringify(toolInputJsonSchema(t.parameters)), 'utf8'),
      }))
      .sort((a, b) => b.rawBytes - a.rawBytes)
      .slice(0, 6);
    const totalRawBytes = heavyWriteTools.reduce((acc, t) => acc + t.rawBytes, 0);
    expect(totalRawBytes).toBeGreaterThan(35_000);
    const heavyIds = heavyWriteTools.map((t) => t.id);

    const res = await discoverToolsTool.execute(
      { domain: 'all', toolIds: heavyIds, includeSchema: true },
      ctx,
    );

    const outputBytes = Buffer.byteLength(res.output, 'utf8');
    expect(outputBytes).toBeLessThanOrEqual(28_500);
    expect(res.output).not.toMatch(CJK_RE);
    expect(res.output).not.toMatch(FORBIDDEN_INTERNAL_JARGON_RE);
    expect(res.metadata?.expandedToolIds).toEqual(heavyIds);
    expect(res.metadata?.budgetTrimmed).toBe(true);

    // Every emitted ```json ... ``` fenced block must parse cleanly with zero truncation corruption.
    const jsonBlocks = [...res.output.matchAll(/```json\n([\s\S]*?)\n```/g)];
    expect(jsonBlocks.length).toBeGreaterThan(0);
    for (const block of jsonBlocks) {
      expect(() => JSON.parse(block[1]!)).not.toThrow();
    }

    const deferred = (res.metadata?.deferredSchemaToolIds ?? []) as string[];
    if (deferred.length > 0) {
      expect(res.output).toContain('discover_tools(toolIds=');
      for (const id of deferred) {
        expect(res.output).toContain(id);
      }
    }
  });
});
