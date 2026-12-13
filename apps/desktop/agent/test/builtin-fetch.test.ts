/**
 * Story 3.6 WP5 builtin registration test — verifies the web_fetch +
 * render_page tools register with correct ids + param schemas (mirror
 * builtin-web-search.test.ts).
 *
 * Tool IDs MUST match the shell handler registration (toolExecution.ts:
 * register('web_fetch', ...) + register('render_page', ...)) — remoteToolProxy
 * routes by id. This test asserts the agent-side ids + zod surface + the
 * LLM-facing semantics in the descriptions (content-type dispatch / hand-off
 * hints; dual-channel render capture + the "web_fetch 更省" guidance).
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { classifyTool } from '../src/runtime/toolPolicy';

// xThread uses the existing tool identity and the same registry schema seen
// by ordinary API and dynamic CLI consumers.
it('web_fetch accepts optional X thread reads without another tool id', () => {
  registerBuiltinTools();
  const tool = registry.get('web_fetch')!;
  expect(
    tool.parameters.safeParse({ url: 'https://x.com/alice/status/123', xThread: true }).success,
  ).toBe(true);
  expect(
    tool.parameters.safeParse({ url: 'https://x.com/alice/status/123', xThread: 'true' }).success,
  ).toBe(false);
});

registerBuiltinTools();

it('Reddit comment budget stays optional and bounded on the existing fetch schema', () => {
  const tool = registry.get('web_fetch')!;
  expect(
    tool.parameters.safeParse({
      url: 'https://reddit.com/r/esp32/comments/abc123/',
      redditComments: 200,
    }).success,
  ).toBe(true);
  for (const redditComments of [0, 201, 1.5, '50'])
    expect(tool.parameters.safeParse({ url: 'https://example.com', redditComments }).success).toBe(
      false,
    );
  const schema = toolInputJsonSchema(tool.parameters) as {
    required: string[];
    properties: Record<string, { maximum?: number }>;
  };
  expect(schema.required).toEqual(['url']);
  expect(schema.properties.redditComments!.maximum).toBe(200);
});

describe('registerBuiltinTools — Story 3.6 WP5 web_fetch builtin', () => {
  it('registers web_fetch with required url + optional maxChars', () => {
    const tool = registry.get('web_fetch');
    expect(tool).toBeDefined();
    expect(tool!.id).toBe('web_fetch');

    const parse = tool!.parameters as z.ZodType<Record<string, unknown>>;
    const params = parse.parse({ url: 'https://example.com/a', maxChars: 8000 });
    expect(params.url).toBe('https://example.com/a');
    expect(params.maxChars).toBe(8000);

    // maxChars optional — bare url parses
    expect(() => parse.parse({ url: 'https://example.com/a' })).not.toThrow();

    // url required — missing it rejects (LLM sees a schema error, not a silent default)
    expect(() => parse.parse({})).toThrow();
  });

  it('description carries the content-type dispatch + hand-off semantics (LLM-facing)', () => {
    const tool = registry.get('web_fetch')!;
    expect(tool.description).toContain('Markdown');
    expect(tool.description).toContain('parse_document');
    expect(tool.description).toContain('analyze_image');
    expect(tool.description).toContain('source URL');
  });

  it('classifies as read (readonly/suggest/auto all可用 — pure fetch, no side effects)', () => {
    expect(classifyTool('web_fetch')).toBe('read');
  });
});

describe('registerBuiltinTools — Story 3.6 WP5 render_page builtin', () => {
  it('registers render_page with required url + optional expandCollapsibles/includeText', () => {
    const tool = registry.get('render_page');
    expect(tool).toBeDefined();
    expect(tool!.id).toBe('render_page');

    const parse = tool!.parameters as z.ZodType<Record<string, unknown>>;
    const params = parse.parse({
      url: 'https://scp-wiki-cn.wikidot.com/scp-173',
      expandCollapsibles: true,
      includeText: false,
    });
    expect(params.url).toBe('https://scp-wiki-cn.wikidot.com/scp-173');
    expect(params.expandCollapsibles).toBe(true);
    expect(params.includeText).toBe(false);

    // both flags optional — bare url parses
    expect(() => parse.parse({ url: 'https://example.com/' })).not.toThrow();

    // url required — missing it rejects
    expect(() => parse.parse({})).toThrow();
  });

  it('description carries the dual-channel + when-to-use semantics (LLM-facing)', () => {
    const tool = registry.get('render_page')!;
    expect(tool.description).toContain('screenshots');
    expect(tool.description).toContain('analyze_image');
    expect(tool.description).toContain('web_fetch');
    expect(tool.description).toContain('collapsible');
  });

  it('classifies as read (readonly/suggest/auto all可用)', () => {
    expect(classifyTool('render_page')).toBe('read');
  });
});

// ── 10-11 fetch child: focus + offset schema additions ──

describe('registerBuiltinTools — web_fetch focus/offset schema (10-11 fetch child)', () => {
  it('focus/offset are optional and coerce per schema; back-compat bare call parses', () => {
    const tool = registry.get('web_fetch')!;
    const parse = tool.parameters as z.ZodType<Record<string, unknown>>;
    expect(() => parse.parse({ url: 'https://example.com/x' })).not.toThrow();
    const full = parse.parse({
      url: 'https://example.com/x',
      focus: 'closure',
      offset: 16000,
      maxChars: 32000,
    });
    expect(full.focus).toBe('closure');
    expect(full.offset).toBe(16000);
    // empty focus rejected (honest param), negative offset rejected
    expect(() => parse.parse({ url: 'https://x', focus: '' })).toThrow();
    expect(() => parse.parse({ url: 'https://x', offset: -1 })).toThrow();
  });

  it('registry JSON schema exposes focus/offset as optional (API + CLI bridge parity)', () => {
    const tool = registry.get('web_fetch')!;
    const schema = toolInputJsonSchema(tool.parameters) as Record<string, unknown>;
    const props = (schema as { properties?: Record<string, unknown> }).properties ?? {};
    const required = (schema as { required?: string[] }).required ?? [];
    expect(required).toEqual(['url']);
    expect(props.focus).toBeDefined();
    expect(props.offset).toBeDefined();
    expect(props.maxChars).toBeDefined();
  });

  it('description documents focus + window continuation in plain language', () => {
    const description = registry.get('web_fetch')!.description;
    expect(description).toContain('focus');
    expect(description).toContain('nextOffset');
    expect(description).toContain('reports honestly when no matches exist');
  });
});
