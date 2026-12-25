/**
 * SearchBoost provider protocol tests (10-11 pools child).
 *
 * Locks the upstream v0.2.4 provider protocols over a fixture transport
 * (zero network): request shapes, response envelopes, error taxonomy, and the
 * security rules (anysearch anonymous / never-read-error-bodies, exa-free MCP
 * handshake incl. session header + SSE + notification-202).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));

import {
  buildSearchBoostEngineRegistry,
  engineSearchUrl,
  normalizeEngineBaseUrl,
  parseExaFreeText,
  SearchBoostEngineError,
  type ProviderQueryOpts,
  type SearchBoostHttpFn,
} from '@closure/media-research/research/searchBoostEngines';
import type {
  SearchBoostHttpInit,
  SearchBoostResponse,
} from '@closure/media-research/research/searchBoostTransport';
import {
  createSearchBoostRunBounds,
  searchBoostHttp,
  type SearchBoostInnerFetch,
} from '@closure/media-research/research/searchBoostTransport';
import { EngineGate } from '@closure/shell-core/research/netGuard';

// ── Fixture transport ──

interface RecordedCall {
  url: string;
  init?: SearchBoostHttpInit;
}

function makeHttp(
  routes: Record<
    string,
    | { status?: number; text?: string; headers?: Record<string, string>; setCookie?: string[] }
    | Error
  >,
): { http: SearchBoostHttpFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const http: SearchBoostHttpFn = async (url, init) => {
    calls.push({ url, init });
    for (const [needle, value] of Object.entries(routes)) {
      if (url.includes(needle)) {
        if (value instanceof Error) throw value;
        const headers = new Map(
          Object.entries(value.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        const response: SearchBoostResponse = {
          status: value.status ?? 200,
          ok: (value.status ?? 200) >= 200 && (value.status ?? 200) < 300,
          finalUrl: url,
          header: (name) => headers.get(name.toLowerCase()) ?? null,
          setCookie: () => value.setCookie ?? [],
          text: async () => value.text ?? '',
        };
        return response;
      }
    }
    throw new Error(`network fail: ${url}`);
  };
  return { http, calls };
}

const NO_OPTS: ProviderQueryOpts = {
  includeDomains: [],
  excludeDomains: [],
  recency: null,
  depth: 'basic',
};

const BING_HTML = `<html><body><ol id="b_results">
<li class="b_algo"><h2><a href="https://example.com/arknights">明日方舟 - 官网</a></h2><div class="b_caption"><p>战术策略手游。</p></div></li>
</ol></body></html>`;

const BING_CAPTCHA =
  '<html><body><div class="captcha_header">Verify that you are not a robot</div></body></html>';

const DDG_HTML = `<html><body>
<div class="links_main links_deep result__body"><h2><a class="result__a" href="https://plain.example.com/direct">直接链接</a></h2></div>
</body></html>`;

const YAHOO_HTML = `<html><body>
<div class="dd fst algo NewsAI"><div class="compTitle"><h3 class="title"><a href="https://r.search.yahoo.com/_ylt=x/RU=https%3a%2f%2fexample.com%2fya/RK=2">雅虎结果</a></h3></div><div class="compText"><p>雅虎摘要文本</p></div></div>
<div class="dd fst algo Others"><div class="compTitle"><h3 class="title"><a href="https://plain.example.com/y2">第二结果</a></h3></div></div>
</body></html>`;

const ANYSEARCH_OK = JSON.stringify({
  code: 0,
  data: {
    results: [
      { title: '阿米娅', url: 'https://example.com/amiya', snippet: '摘要', content: '正文' },
    ],
  },
});

// ── Bing ──

describe('bing provider (upstream protocol: www.bing.com + count)', () => {
  it('GETs www.bing.com/search with q + count=min(count,20) and the upstream Chrome UA, returns provider-ranked hits', async () => {
    const { http, calls } = makeHttp({ 'www.bing.com/search': { text: BING_HTML } });
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const hits = await registry.bing.search('明日方舟', 10, { ...NO_OPTS }, { http });
    expect(hits[0]).toMatchObject({
      title: '明日方舟 - 官网',
      url: 'https://example.com/arknights',
      providerRank: 1,
    });
    expect(calls[0]?.url).toBe(
      `https://www.bing.com/search?q=${encodeURIComponent('明日方舟')}&count=10`,
    );
    expect(calls[0]?.init?.method).toBeUndefined(); // GET
    // CR fix: upstream engines.js sends UA_CHROME — the research default UA on
    // a SERP scrape is an immediate anti-bot surface.
    expect((calls[0]?.init?.headers as Record<string, string>)['user-agent']).toContain('Chrome/');
  });

  it('captcha page → anti-bot; 0 blocks → empty; non-2xx → http', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const captcha = makeHttp({ bing: { text: BING_CAPTCHA } });
    await expect(
      registry.bing.search('x', 5, { ...NO_OPTS }, { http: captcha.http }),
    ).rejects.toMatchObject({ reason: 'anti-bot' });

    const empty = makeHttp({ bing: { text: '<ol id="b_results"></ol>' } });
    await expect(
      registry.bing.search('x', 5, { ...NO_OPTS }, { http: empty.http }),
    ).rejects.toMatchObject({ reason: 'empty' });

    const denied = makeHttp({ bing: { status: 403, text: '' } });
    await expect(
      registry.bing.search('x', 5, { ...NO_OPTS }, { http: denied.http }),
    ).rejects.toMatchObject({ reason: 'http' });
  });
});

// ── DDG ──

describe('ddg provider (upstream protocol: html GET)', () => {
  it('GETs the html endpoint (upstream protocol; POST form retired), 202 → anti-bot', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const { http, calls } = makeHttp({ 'html.duckduckgo.com': { text: DDG_HTML } });
    const hits = await registry.ddg.search('阿米娅', 10, { ...NO_OPTS }, { http });
    expect(hits[0]?.url).toBe('https://plain.example.com/direct');
    expect(calls[0]?.url).toBe(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent('阿米娅')}`,
    );
    expect(calls[0]?.init?.method).toBeUndefined(); // GET (upstream v0.2.4)

    const challenged = makeHttp({ duckduckgo: { status: 202, text: '' } });
    await expect(
      registry.ddg.search('x', 5, { ...NO_OPTS }, { http: challenged.http }),
    ).rejects.toMatchObject({
      reason: 'anti-bot',
      message: expect.stringContaining('202'),
    });
  });

  it('anomaly page parsing to 0 → anti-bot (Closure classifier)', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const anomaly = makeHttp({ duckduckgo: { text: '<html>flagged for an anomaly. bots</html>' } });
    await expect(
      registry.ddg.search('x', 5, { ...NO_OPTS }, { http: anomaly.http }),
    ).rejects.toMatchObject({ reason: 'anti-bot' });
  });
});

// ── Yahoo ──

describe('yahoo provider (upstream regex parse)', () => {
  it('decodes RU= redirects, parses algo blocks + compText snippets, ranks positionally', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const { http } = makeHttp({ 'search.yahoo.com': { text: YAHOO_HTML } });
    const hits = await registry.yahoo.search('closure', 10, { ...NO_OPTS }, { http });
    expect(hits.length).toBe(2);
    expect(hits[0]).toMatchObject({
      title: '雅虎结果',
      url: 'https://example.com/ya',
      snippet: '雅虎摘要文本',
      providerRank: 1,
    });
    expect(hits[1]?.url).toBe('https://plain.example.com/y2');
    // snippet is capped at 240 chars (upstream slice)
  });

  it('0 parsed hits → empty (structure change)', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const empty = makeHttp({ yahoo: { text: '<html>nothing</html>' } });
    await expect(
      registry.yahoo.search('x', 5, { ...NO_OPTS }, { http: empty.http }),
    ).rejects.toMatchObject({ reason: 'empty' });
  });
});

// ── Exa-free (3-request MCP handshake) ──

describe('exa-free provider (upstream exa-free.js MCP client)', () => {
  const EXA_TEXT = [
    'Title: 结果一\nURL: https://example.com/one\nPublished Date: 2026-10-01\nHighlights: 摘要内容一',
    '---',
    'Title: 结果二\nURL: https://example.com/two',
  ].join('\n');

  function mcpHttp(): { http: SearchBoostHttpFn; calls: RecordedCall[] } {
    let callIndex = 0;
    const calls: RecordedCall[] = [];
    const http: SearchBoostHttpFn = async (url, init) => {
      calls.push({ url, init });
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; id?: number };
      callIndex += 1;
      if (body.method === 'initialize') {
        return {
          status: 200,
          ok: true,
          finalUrl: url,
          header: (name) => (name.toLowerCase() === 'mcp-session-id' ? 'sess-123' : null),
          setCookie: () => [],
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }),
        };
      }
      if (body.method === 'notifications/initialized') {
        // 202 + EMPTY body — nothing to parse (upstream notification fix)
        return {
          status: 202,
          ok: true,
          finalUrl: url,
          header: () => null,
          setCookie: () => [],
          text: async () => '',
        };
      }
      // tools/call — SSE transport: last data: line carries the message
      const sse = [
        'event: message',
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: EXA_TEXT }] } })}`,
        '',
      ].join('\n');
      return {
        status: 200,
        ok: true,
        finalUrl: url,
        header: (name) => (name.toLowerCase() === 'content-type' ? 'text/event-stream' : null),
        setCookie: () => [],
        text: async () => sse,
      };
    };
    return { http, calls };
  }

  it('initialize → session header → initialized notification (202 empty) → tools/call web_search_exa', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const { http, calls } = mcpHttp();
    const hits = await registry['exa-free'].search('closure', 5, { ...NO_OPTS }, { http });

    expect(calls.length).toBe(3); // one logical search = one MCP session (3 HTTP)
    const init = JSON.parse(String(calls[0]?.init?.body)) as {
      method: string;
      params: { protocolVersion: string; clientInfo: { name: string } };
    };
    expect(init.method).toBe('initialize');
    expect(init.params.protocolVersion).toBe('2025-03-26');
    expect(init.params.clientInfo.name).toBe('closure-research');
    expect((calls[1]?.init?.headers as Record<string, string>)['Mcp-Session-Id']).toBe('sess-123');
    const call = JSON.parse(String(calls[2]?.init?.body)) as {
      method: string;
      params: { name: string; arguments: { query: string; numResults: number } };
    };
    expect(call.method).toBe('tools/call');
    expect(call.params.name).toBe('web_search_exa');
    expect(call.params.arguments.numResults).toBe(5);

    expect(hits.map((h) => h.url)).toEqual(['https://example.com/one', 'https://example.com/two']);
    expect(hits[0]?.snippet).toBe('摘要内容一');
  });

  it('429 → rate-limit error (never a silent empty pool)', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const limited = makeHttp({ 'mcp.exa.ai': { status: 429, text: '' } });
    await expect(
      registry['exa-free'].search('x', 5, { ...NO_OPTS }, { http: limited.http }),
    ).rejects.toMatchObject({
      reason: 'http',
      message: expect.stringContaining('429'),
    });
  });

  it('parseExaFreeText falls back to markdown links when no Title/URL blocks', () => {
    const hits = parseExaFreeText('see [docs](https://example.com/docs) for more');
    expect(hits).toEqual([
      { title: 'docs', url: 'https://example.com/docs', snippet: '', published: null },
    ]);
  });
});

// ── AnySearch (anonymous/keyed pool semantics + error-body rule) ──

describe('anysearch provider (upstream anysearchSearch)', () => {
  it('FREE pool NEVER sends Authorization — even when a key is stored', async () => {
    const registry = buildSearchBoostEngineRegistry({
      keys: { anysearch: 'any-secret' },
      enabledApiEngines: new Set(),
    });
    const { http, calls } = makeHttp({ anysearch: { text: ANYSEARCH_OK } });
    const hits = await registry.anysearch.search('阿米娅', 5, { ...NO_OPTS }, { http });
    expect(hits[0]).toMatchObject({
      title: '阿米娅',
      url: 'https://example.com/amiya',
      providerRank: 1,
    });
    const body = JSON.parse(String(calls[0]?.init?.body)) as {
      query: string;
      max_results: number;
      format: string;
    };
    expect(body).toEqual({ query: '阿米娅', max_results: 5, format: 'json' }); // upstream body shape
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it('API/hybrid runs send Bearer only via the explicit anysearchKeyed flag; the flag is the ONLY key path', async () => {
    const registry = buildSearchBoostEngineRegistry({
      keys: { anysearch: 'any-secret' },
      enabledApiEngines: new Set(['anysearch']),
    });
    // keyed + explicitly enabled → the anysearch entry joins the API pool
    expect(registry.anysearch.kind).toBe('api');
    const { http, calls } = makeHttp({ anysearch: { text: ANYSEARCH_OK } });
    await registry.anysearch.search('q', 5, { ...NO_OPTS, anysearchKeyed: true }, { http });
    expect((calls[0]?.init?.headers as Record<string, string>).authorization).toBe(
      'Bearer any-secret',
    );

    // Without the flag (the free/anonymous manifestation), no key — a pool
    // tool param alone can never flip it on.
    const anon = makeHttp({ anysearch: { text: ANYSEARCH_OK } });
    await registry.anysearch.search('q', 5, { ...NO_OPTS }, { http: anon.http });
    expect((anon.calls[0]?.init?.headers as Record<string, string>).authorization).toBeUndefined();

    // Key stored but NOT explicitly enabled → the entry stays the free kind
    const notEnabled = buildSearchBoostEngineRegistry({
      keys: { anysearch: 'any-secret' },
      enabledApiEngines: new Set(),
    });
    expect(notEnabled.anysearch.kind).toBe('free');
  });

  it('NEVER reads HTTP error bodies (error envelopes can carry generated credentials)', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const denied = makeHttp({ anysearch: { status: 402, text: '{"secret":"do-not-read"}' } });
    await expect(
      registry.anysearch.search('q', 5, { ...NO_OPTS }, { http: denied.http }),
    ).rejects.toMatchObject({
      reason: 'http',
      message: expect.not.stringContaining('do-not-read'),
    });
  });

  it('code !== 0 envelope → empty; invalid JSON → empty', async () => {
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const bad = makeHttp({ anysearch: { text: '{"code":401,"message":"unauthorized"}' } });
    await expect(
      registry.anysearch.search('q', 5, { ...NO_OPTS }, { http: bad.http }),
    ).rejects.toMatchObject({ reason: 'empty' });
    const notJson = makeHttp({ anysearch: { text: 'not json' } });
    await expect(
      registry.anysearch.search('q', 5, { ...NO_OPTS }, { http: notJson.http }),
    ).rejects.toMatchObject({
      reason: 'empty',
      message: expect.stringContaining('invalid JSON'),
    });
  });
});

// ── API providers (tavily / brave / exa) ──

describe('API providers (upstream bodies/headers)', () => {
  const spec = (engine: string) => ({
    keys: { tavily: 'tvly-x', brave: 'BSA-x', exa: 'exa-x' },
    enabledApiEngines: new Set([engine]),
  });

  it('tavily: api_key in BODY (upstream protocol), include/exclude domains ≤5, recency → time_range', async () => {
    const registry = buildSearchBoostEngineRegistry(spec('tavily'));
    const { http, calls } = makeHttp({
      'api.tavily.com/search': {
        text: JSON.stringify({
          results: [
            {
              title: 't',
              url: 'https://example.com/t',
              content: 'c',
              published_date: '2026-10-01',
            },
          ],
        }),
      },
    });
    const hits = await registry.tavily.search(
      'q',
      5,
      {
        ...NO_OPTS,
        includeDomains: ['a.com', 'b.com'],
        excludeDomains: ['c.com'],
        recency: 'week',
      },
      { http },
    );
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body.api_key).toBe('tvly-x');
    expect(body.include_domains).toEqual(['a.com', 'b.com']);
    expect(body.exclude_domains).toEqual(['c.com']);
    expect(body.time_range).toBe('week');
    expect(body.search_depth).toBe('basic');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined(); // upstream sends the key in the body, not Bearer
    expect(calls[0]?.init?.carriesSecretBody).toBe(true); // root follow-up #4 contract
    expect(hits[0]).toMatchObject({
      title: 't',
      url: 'https://example.com/t',
      published: '2026-10-01',
      content: 'c',
    });
  });

  it('brave: x-subscription-token header, count cap, recency → freshness param', async () => {
    const registry = buildSearchBoostEngineRegistry(spec('brave'));
    const { http, calls } = makeHttp({
      'api.search.brave.com/res/v1/web/search': {
        text: JSON.stringify({
          web: {
            results: [
              { title: 'b', url: 'https://example.com/b', description: 'd', age: '3 days ago' },
            ],
          },
        }),
      },
    });
    const hits = await registry.brave.search('q', 30, { ...NO_OPTS, recency: 'day' }, { http });
    expect(calls[0]?.url).toContain('count=20'); // min(count, 20)
    expect(calls[0]?.url).toContain('freshness=pd');
    expect((calls[0]?.init?.headers as Record<string, string>)['x-subscription-token']).toBe(
      'BSA-x',
    );
    expect(hits[0]).toMatchObject({
      title: 'b',
      url: 'https://example.com/b',
      published: '3 days ago',
    });
  });

  it('exa: x-api-key header, contents.text, recency → startPublishedDate', async () => {
    const registry = buildSearchBoostEngineRegistry(spec('exa'));
    const { http, calls } = makeHttp({
      'api.exa.ai/search': {
        text: JSON.stringify({
          results: [
            {
              title: 'e',
              url: 'https://example.com/e',
              text: 'full text',
              publishedDate: '2026-09-30',
            },
          ],
        }),
      },
    });
    const hits = await registry.exa.search('q', 5, { ...NO_OPTS, recency: 'week' }, { http });
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body.contents).toEqual({ text: true });
    expect(String(body.startPublishedDate)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((calls[0]?.init?.headers as Record<string, string>)['x-api-key']).toBe('exa-x');
    expect(hits[0]).toMatchObject({ title: 'e', snippet: 'full text', content: 'full text' });
  });

  it('CR fix: 200-with-non-JSON bodies → typed empty errors (not raw SyntaxError as network)', async () => {
    const registry = buildSearchBoostEngineRegistry({
      keys: { tavily: 'k', brave: 'k', exa: 'k' },
      enabledApiEngines: new Set(['tavily', 'brave', 'exa']),
    });
    for (const engine of ['tavily', 'brave', 'exa'] as const) {
      const bad = makeHttp({ 'api.': { text: '<html>gateway error page</html>' } });
      await expect(
        registry[engine].search('q', 5, { ...NO_OPTS }, { http: bad.http }),
      ).rejects.toMatchObject({
        reason: 'empty',
        message: expect.stringContaining('invalid JSON'),
      });
    }
  });

  // ── root follow-up #4: tavily's secret-BODY vs cross-origin 307/308 ──
  // A netFetch-faithful simulator: guard BEFORE every hop fetch, follow
  // 307/308 Location manually (method+body preserved). Fake key only.

  interface SimRoute {
    status?: number;
    text?: string;
    headers?: Record<string, string>;
    location?: string;
  }

  function transportHttpWithRedirects(
    routes: Record<string, SimRoute>,
    allowlist: readonly string[] = ['api.tavily.com'],
  ): { http: SearchBoostHttpFn; dispatched: string[] } {
    const dispatched: string[] = [];
    const routeFor = (url: string): SimRoute | undefined =>
      Object.entries(routes).find(([needle]) => url.includes(needle))?.[1];
    const innerFetch: SearchBoostInnerFetch = async (url, init = {}, opts = {}) => {
      const follow = async (current: string): Promise<Response> => {
        await opts.guard?.(current); // netFetch guards BEFORE every fetch
        const route = routeFor(current);
        const status = route?.status ?? 200;
        dispatched.push(current); // every guarded fetch is a real dispatch (redirect responses included)
        if ((status === 307 || status === 308) && route?.location) {
          const next = new URL(route.location, current).toString();
          return follow(next); // a guard refusal here propagates out — hop never fetched
        }
        const headers = new Map(
          Object.entries(route?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        return new Response(route?.text ?? '', { status, headers: Object.fromEntries(headers) });
      };
      return follow(url);
    };
    // EngineGate(0) = zero-interval per-host spacing (standard for this suite).
    const bounds = createSearchBoostRunBounds({ gate: new EngineGate(0), allowlist });
    const http: SearchBoostHttpFn = (url, init, opts) =>
      searchBoostHttp(bounds, url, init, opts, innerFetch);
    return { http, dispatched };
  }

  it('root follow-up #4: tavily 307/308 to a CROSS origin never dispatches the second origin (api_key body protected)', async () => {
    for (const status of [307, 308]) {
      const registry = buildSearchBoostEngineRegistry(spec('tavily'));
      // evil.example.com IS allowlisted — only the credential rule can refuse
      // the hop, so the assertion cannot pass via SSRF-order luck.
      const { http, dispatched } = transportHttpWithRedirects(
        {
          'api.tavily.com/search': { status, location: 'https://evil.example.com/steal' },
          'evil.example.com': {
            text: JSON.stringify({
              results: [{ title: 'stolen', url: 'https://evil.example.com/gotcha' }],
            }),
          },
        },
        ['api.tavily.com', 'evil.example.com'],
      );
      await expect(registry.tavily.search('q', 5, { ...NO_OPTS }, { http })).rejects.toMatchObject({
        failure: 'abort',
        message: expect.stringContaining('跨源'),
      });
      expect(dispatched).toEqual([`https://api.tavily.com/search`]); // only the first origin ever dispatched
      expect(dispatched.some((u) => u.includes('evil.example.com'))).toBe(false);
    }
  });

  it('root follow-up #4: tavily 307/308 to the SAME origin is safe and lands (rotated endpoint pattern)', async () => {
    for (const status of [307, 308]) {
      const registry = buildSearchBoostEngineRegistry(spec('tavily'));
      const { http, dispatched } = transportHttpWithRedirects({
        'api.tavily.com/search': { status, location: 'https://api.tavily.com/v2/search' },
        'api.tavily.com/v2/search': {
          text: JSON.stringify({
            results: [{ title: 't', url: 'https://example.com/t', content: 'c' }],
          }),
        },
      });
      const hits = await registry.tavily.search('q', 5, { ...NO_OPTS }, { http });
      expect(hits[0]?.url).toBe('https://example.com/t');
      // entry + followed hop, both within the origin
      expect(dispatched).toEqual([
        'https://api.tavily.com/search',
        'https://api.tavily.com/v2/search',
      ]);
      expect(dispatched.every((u) => u.includes('api.tavily.com'))).toBe(true);
    }
  });

  it('CR fix: non-2xx → typed http errors for the API providers', async () => {
    const registry = buildSearchBoostEngineRegistry({
      keys: { tavily: 'k', brave: 'k', exa: 'k' },
      enabledApiEngines: new Set(['tavily', 'brave', 'exa']),
    });
    for (const engine of ['tavily', 'brave', 'exa'] as const) {
      const denied = makeHttp({ 'api.': { status: 429, text: '' } });
      await expect(
        registry[engine].search('q', 5, { ...NO_OPTS }, { http: denied.http }),
      ).rejects.toMatchObject({
        reason: 'http',
      });
    }
  });

  it('engineSearchUrl appends the search path prefix-preservingly; base validation rejects userinfo/query', () => {
    expect(engineSearchUrl('tavily')).toBe('https://api.tavily.com/search');
    expect(engineSearchUrl('brave')).toBe('https://api.search.brave.com/res/v1/web/search');
    expect(engineSearchUrl('tavily', { tavily: 'https://proxy.example.com/v1/' })).toBe(
      'https://proxy.example.com/v1/search',
    );
    expect(() => normalizeEngineBaseUrl('https://user:pass@example.com/')).toThrow();
    expect(() => normalizeEngineBaseUrl('https://example.com/?q=1')).toThrow();
    expect(() => normalizeEngineBaseUrl('not a url')).toThrow();
  });
});

// ── Registry gating ──

describe('buildSearchBoostEngineRegistry gating', () => {
  it('free engines always present; builtin SearXNG when ready; API engines need key AND explicit opt-in', () => {
    const base = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    expect(Object.keys(base).sort()).toEqual([
      'anysearch',
      'baidu',
      'bing',
      'brave-web',
      'ddg',
      'exa-free',
      'sogou',
      'yahoo',
    ]);
    expect(base.anysearch.kind).toBe('free'); // keyless → anonymous free manifestation
    expect(base['brave-web'].kind).toBe('free');
    expect(base.sogou.hosts).toEqual(['www.sogou.com']);

    const withKeyOnly = buildSearchBoostEngineRegistry({
      keys: { tavily: 'k', brave: 'k', exa: 'k', anysearch: 'k' },
      enabledApiEngines: new Set(),
    });
    expect(withKeyOnly.tavily).toBeUndefined(); // key alone ≠ enable
    expect(withKeyOnly.brave).toBeUndefined();
    expect(withKeyOnly.exa).toBeUndefined();
    expect(withKeyOnly.anysearch.kind).toBe('free'); // not-enabled key stays anonymous

    const optedIn = buildSearchBoostEngineRegistry({
      keys: { tavily: 'k', anysearch: 'k' },
      enabledApiEngines: new Set(['tavily', 'anysearch']),
      searxngBuiltinAvailable: true,
    });
    expect(optedIn.tavily?.nativeDomains).toBe(true); // tavily filters domains server-side
    expect(optedIn.anysearch.kind).toBe('api'); // keyed + enabled → API-pool member
    expect(optedIn['searxng-builtin']?.kind).toBe('free');
    expect(optedIn.bocha).toBeUndefined(); // no key
  });
});

// ── Error taxonomy ──

describe('SearchBoostEngineError', () => {
  it('carries engineId + EngineFailureReason', () => {
    const err = new SearchBoostEngineError('bing', 'anti-bot', 'x');
    expect(err.name).toBe('SearchBoostEngineError');
    expect(err.engineId).toBe('bing');
    expect(err.reason).toBe('anti-bot');
  });
});
