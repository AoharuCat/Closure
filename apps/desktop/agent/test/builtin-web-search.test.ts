/**
 * web_search builtin registration test (Story 3.6 WP4 + 10-11 SearchBoost
 * pools: fusion params).
 *
 * Tool ID MUST match the shell handler registration (toolExecution.ts:
 * register('web_search', ...)) — remoteToolProxy routes by id. Locks:
 * - query required / limit optional (back-compat), plus the fusion params
 *   (queries ≤3, domain filters ≤10, ranking, pool) with honest rejection of
 *   malformed input (LLM sees a schema error, not a silent default).
 * - The registry JSON schema (toolInputJsonSchema, draft-7 — the SAME
 *   compilation the ordinary API provider and the CLI bridge face use) exposes
 *   every new parameter as optional with query required — schema parity for
 *   both consumers without touching held bridge files.
 * - The description stays plain-language (说人话) and states the settled
 *   pool semantics: automatic search is strictly free; api/hybrid only runs
 *   explicitly enabled + credentialed providers; a manual engine order stays
 *   sequential.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { classifyTool } from '../src/runtime/toolPolicy';

registerBuiltinTools();

it('Reddit sources are optional on the same API/CLI registry schema, with bounded scopes', () => {
  const tool = registry.get('web_search')!;
  const schema = toolInputJsonSchema(tool.parameters) as {
    properties: Record<string, { enum?: string[]; maxItems?: number }>;
    required: string[];
  };
  expect(schema.required).toEqual(['query']);
  expect(schema.properties.source!.enum).toEqual(['web', 'x', 'web+x', 'reddit', 'web+reddit']);
  expect(schema.properties.subreddits!.maxItems).toBe(5);
  expect(
    tool.parameters.safeParse({ query: 'display', source: 'reddit', subreddits: ['esp32'] })
      .success,
  ).toBe(true);
  expect(
    tool.parameters.safeParse({ query: 'display', source: 'web+reddit', subreddits: ['r/esp32'] })
      .success,
  ).toBe(true);
  expect(
    tool.parameters.safeParse({
      query: 'display',
      source: 'reddit',
      subreddits: Array(6).fill('esp32'),
    }).success,
  ).toBe(false);
  expect(
    tool.parameters.safeParse({ query: 'display', source: 'reddit', subreddits: ['evil/route'] })
      .success,
  ).toBe(false);
});

describe('X parameters on existing web_search', () => {
  it('keeps new modes additive in the registry and API/CLI JSON schema', () => {
    const tool = registry.get('web_search')!;
    const schema = toolInputJsonSchema(tool.parameters) as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(schema.required).toEqual(['query']);
    for (const field of [
      'source',
      'xMode',
      'username',
      'fromDate',
      'toDate',
      'allowedXHandles',
      'excludedXHandles',
    ])
      expect(schema.properties[field]).toBeDefined();
    for (const xMode of ['keyword', 'semantic', 'user'])
      expect(
        tool.parameters.safeParse({ query: 'research', source: 'x', xMode, username: '@alice' })
          .success,
      ).toBe(true);
    expect(
      tool.parameters.safeParse({ query: 'q', allowedXHandles: Array(21).fill('alice') }).success,
    ).toBe(false);
    expect(tool.parameters.safeParse({ query: 'q', username: 'https://evil.test' }).success).toBe(
      false,
    );
    expect(tool.parameters.safeParse({ query: 'q', fromDate: '2026-1-1' }).success).toBe(false);
    expect(tool.parameters.safeParse({ query: 'q', source: 'other' }).success).toBe(false);
  });
});

describe('registerBuiltinTools — web_search builtin (fusion params)', () => {
  it('registers web_search with required query + optional limit (back-compat)', () => {
    const tool = registry.get('web_search');
    expect(tool).toBeDefined();
    expect(tool!.id).toBe('web_search');

    const parse = tool!.parameters as z.ZodType<Record<string, unknown>>;
    const params = parse.parse({ query: '明日方舟 世界观', limit: 5 });
    expect(params.query).toBe('明日方舟 世界观');
    expect(params.limit).toBe(5);

    // limit optional — bare query parses
    expect(() => parse.parse({ query: 'x' })).not.toThrow();

    // query required — missing it rejects (LLM sees a schema error, not a silent default)
    expect(() => parse.parse({})).toThrow();
  });

  it('parses the fusion params and rejects malformed values', () => {
    const parse = registry.get('web_search')!.parameters as z.ZodType<Record<string, unknown>>;

    const full = parse.parse({
      query: 'closure 写作工具',
      queries: ['closure 写作', 'closure vs orison'],
      includeDomains: ['github.com'],
      excludeDomains: ['twitter.com'],
      ranking: 'research',
      pool: 'hybrid',
    });
    expect(full.queries).toEqual(['closure 写作', 'closure vs orison']);
    expect(full.includeDomains).toEqual(['github.com']);
    expect(full.ranking).toBe('research');
    expect(full.pool).toBe('hybrid');

    // >3 variants rejected — the bounded variant contract lives in the schema
    expect(() => parse.parse({ query: 'x', queries: ['a', 'b', 'c', 'd'] })).toThrow();
    // empty / whitespace-only strings rejected inside the arrays (trimmed min-1)
    expect(() => parse.parse({ query: 'x', queries: [''] })).toThrow();
    expect(() => parse.parse({ query: 'x', queries: ['  '] })).toThrow();
    expect(() => parse.parse({ query: 'x', includeDomains: [''] })).toThrow();
    expect(() => parse.parse({ query: 'x', excludeDomains: ['  '] })).toThrow();
    // limit advertised max enforced by the schema (honest describe, no silent clamp)
    expect(() => parse.parse({ query: 'x', limit: 11 })).toThrow();
    // unknown enum values rejected (no silent fallback to balanced/free)
    expect(() => parse.parse({ query: 'x', ranking: 'bogus' as never })).toThrow();
    expect(() => parse.parse({ query: 'x', pool: 'auto' as never })).toThrow();

    // every fusion param optional — a bare query still parses
    expect(() => parse.parse({ query: 'x' })).not.toThrow();
  });

  it('registry JSON schema (toolInputJsonSchema — the API + CLI bridge compilation) exposes the fusion params as optional with query required', () => {
    const tool = registry.get('web_search')!;
    const schema = toolInputJsonSchema(tool.parameters) as Record<string, unknown>;
    const props = (schema as { properties?: Record<string, unknown> }).properties ?? {};
    const required = (schema as { required?: string[] }).required ?? [];

    // Both production consumers compile THIS registry schema:
    // ordinary API — provider/ipc-provider.ts toolInputJsonSchema(t.parameters);
    // CLI bridge face — bridgeExecutor buildBridgeFaceEntries toolInputJsonSchema(tool.parameters).
    expect(required).toEqual(['query']);
    for (const param of [
      'limit',
      'queries',
      'includeDomains',
      'excludeDomains',
      'ranking',
      'pool',
    ]) {
      expect(props[param], `schema 应含可选参数 ${param}`).toBeDefined();
      expect(required).not.toContain(param);
    }
    // enum surface survives compilation (models see the closed choices)
    expect((props.ranking as { enum?: string[] }).enum).toEqual(['balanced', 'research', 'fresh']);
    expect((props.pool as { enum?: string[] }).enum).toEqual(['free', 'api', 'hybrid']);
    // bounded arrays survive as JSON Schema arrays
    expect((props.queries as { type?: string }).type).toBe('array');
    expect((props.includeDomains as { type?: string }).type).toBe('array');
  });

  it('description carries the settled pool semantics (LLM-facing, plain language)', () => {
    const description = registry.get('web_search')!.description;
    // automatic search is strictly free
    expect(description).toContain('自动搜索永远只用免费引擎');
    // api/hybrid only runs explicitly enabled + credentialed providers
    expect(description).toContain('已显式启用并配置密钥');
    // manual engine order stays sequential AND honestly says fusion params no-op there
    expect(description).toContain('逐引擎');
    expect(description).toContain('参数不生效');
    // multi-engine merge + provenance retained
    expect(description).toContain('标注来源引擎');
  });

  it('classifies as read (readonly/suggest/auto all可用 — pure query, no side effects)', () => {
    expect(classifyTool('web_search')).toBe('read');
  });
});
