/**
 * SearchBoost fusion runner tests (10-11 pools child).
 *
 * The automatic production path over a fixture inner transport (zero network):
 * pool composition + credential gating, cross-engine fusion, cache identity,
 * waiter-isolated cancellation, budget-exhaustion (unattempted ≠ empty), and
 * partial/all-failure classification.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));

import type { SearchConfig } from '@closure/shared-contracts';
import { EngineGate, createSearchResultCache } from '@closure/shell-core/research/netGuard';
import type { SearchChainOutcome } from '@closure/media-research/research/searchChain';
import {
  resolveFusionPool,
  resetSearchBoostFlightsForTest,
  runSearchBoostFusion,
} from '@closure/media-research/research/searchBoostRunner';
import { credentialFingerprint } from '@closure/shell-core/research/searchBoostFlight';
import { buildSearchBoostEngineRegistry } from '@closure/media-research/research/searchBoostEngines';
import type { SearchBoostInnerFetch } from '@closure/media-research/research/searchBoostTransport';

// ── Fixture transport ──

interface FixtureResponse {
  status?: number;
  text?: string;
  headers?: Record<string, string>;
}

function makeInnerFetch(routes: Record<string, FixtureResponse>): {
  innerFetch: SearchBoostInnerFetch;
  calls: Array<{ url: string; body?: unknown; headers?: unknown }>;
} {
  const calls: Array<{ url: string; body?: unknown; headers?: unknown }> = [];
  const innerFetch: SearchBoostInnerFetch = async (url, init = {}) => {
    calls.push({ url, body: init.body, headers: init.headers });
    for (const [needle, value] of Object.entries(routes)) {
      if (url.includes(needle)) {
        const headers = new Map(
          Object.entries(value.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        return new Response(value.text ?? '', {
          status: value.status ?? 200,
          headers: Object.fromEntries(headers),
        });
      }
    }
    throw new Error(`network fail: ${url}`);
  };
  return { innerFetch, calls };
}

const BING_HTML = (q: string) => `<html><body><ol id="b_results">
<li class="b_algo"><h2><a href="https://shared.example.com/x">${q} 共同结果</a></h2><div class="b_caption"><p>共同摘要</p></div></li>
<li class="b_algo"><h2><a href="https://bing.example.com/only">bing 独有</a></h2><div class="b_caption"><p>bing 摘要</p></div></li>
</ol></body></html>`;

const DDG_HTML = (q: string) => `<html><body>
<div class="links_main links_deep result__body"><h2><a class="result__a" href="https://shared.example.com/x">${q} 共同</a></h2></div>
<div class="links_main links_deep result__body"><h2><a class="result__a" href="https://ddg.example.com/only">ddg 独有</a></h2></div>
</body></html>`;

const YAHOO_EMPTY = '<html><body>no results</body></html>';

/** Standard keyless free-pool routes (shared across describes). */
const FREE_ROUTES = {
  'www.bing.com': { text: BING_HTML('q') },
  duckduckgo: { text: DDG_HTML('q') },
  'search.yahoo.com': { text: YAHOO_EMPTY },
  'mcp.exa.ai': {},
  anysearch: { text: JSON.stringify({ code: 0, data: { results: [] } }) },
  'www.baidu.com': { text: '<html><div id="content_left"></div></html>' },
  'www.sogou.com': { text: '<html><div class="results"></div></html>' },
};

function defaultDeps(overrides: Partial<Parameters<typeof runSearchBoostFusion>[1]> = {}) {
  return {
    loadConfig: () => ({}) as SearchConfig,
    managedSearchAvailable: () => false,
    gate: new EngineGate(0),
    cache: createSearchResultCache<SearchChainOutcome>(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSearchBoostFlightsForTest();
});

// ── Pool composition ──

describe('automatic pool composition (root acceptance: default/free REALLY free)', () => {
  /** Every key stored + every API id enabled — the worst-case paid-fanout temptation. */
  const ALL_KEYS_ENABLED: SearchConfig = {
    tavilyApiKey: 'tvly',
    braveApiKey: 'BSA',
    exaApiKey: 'exa',
    anysearchApiKey: 'any',
    bochaApiKey: 'bocha',
    enabledApiEngines: ['tavily', 'brave', 'exa', 'anysearch', 'bocha'],
  };

  function credentialedHeader(call: { headers?: unknown; url: string }): boolean {
    const headers = (call.headers ?? {}) as Record<string, string>;
    return Boolean(
      headers.authorization || headers['x-api-key'] || headers['x-subscription-token'],
    );
  }

  it('stored keys WITHOUT enabledApiEngines → default auto run stays strictly keyless, ZERO credentialed HTTP', async () => {
    const { innerFetch, calls } = makeInnerFetch(FREE_ROUTES);
    const storedOnly: SearchConfig = { ...ALL_KEYS_ENABLED, enabledApiEngines: [] };
    const outcome = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch, loadConfig: () => storedOnly }),
    );
    expect(outcome.mode).toBe('fusion');
    expect(outcome.engines).toContain('bing');
    const urls = calls.map((c) => c.url);
    expect(urls.some((u) => u.includes('tavily'))).toBe(false);
    expect(urls.some((u) => u.includes('api.search.brave.com'))).toBe(false);
    expect(urls.some((u) => u.includes('api.exa.ai'))).toBe(false);
    expect(urls.some((u) => u.includes('bochaai'))).toBe(false);
    expect(calls.some(credentialedHeader)).toBe(false);
  });

  it('default auto run WITH configured + enabled API engines collaborates seamlessly while respecting disabledFreeEngines', async () => {
    const { innerFetch, calls } = makeInnerFetch({
      ...FREE_ROUTES,
      'api.tavily.com': {
        text: JSON.stringify({
          results: [{ title: 'Tavily 命中', url: 'https://tavily.example.com/1', content: '摘要' }],
        }),
      },
    });
    const cfg: SearchConfig = {
      tavilyApiKey: 'tvly',
      enabledApiEngines: ['tavily'],
      disabledFreeEngines: ['ddg', 'yahoo'],
    };
    const outcome = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch, loadConfig: () => cfg }),
    );
    expect(outcome.mode).toBe('fusion');
    expect(outcome.engines).toContain('bing');
    expect(outcome.engines).toContain('tavily');
    expect(calls.some((c) => c.url.includes('duckduckgo'))).toBe(false);
    expect(calls.some((c) => c.url.includes('search.yahoo.com'))).toBe(false);
    expect(calls.some((c) => c.url.includes('api.tavily.com'))).toBe(true);
  });

  it('explicit pool:"free" with ALL keys stored + enabled → strictly keyless behavior', async () => {
    const { innerFetch, calls } = makeInnerFetch(FREE_ROUTES);
    const outcome = await runSearchBoostFusion(
      { query: 'q', pool: 'free' },
      defaultDeps({ innerFetch, loadConfig: () => ALL_KEYS_ENABLED }),
    );
    expect(outcome.engines).toContain('anysearch');
    expect(calls.some(credentialedHeader)).toBe(false);
  });

  it('anysearch keeps its ANONYMOUS free route in pool:"free" even when keyed + enabled; auto/hybrid runs it once, keyed', async () => {
    // free pool: anonymous anysearch dispatches without auth despite the key
    const free = makeInnerFetch(FREE_ROUTES);
    const freeOutcome = await runSearchBoostFusion(
      { query: 'q', pool: 'free' },
      defaultDeps({ innerFetch: free.innerFetch, loadConfig: () => ALL_KEYS_ENABLED }),
    );
    expect(freeOutcome.engines).toContain('anysearch');
    const freeAnysearch = free.calls.find((c) => c.url.includes('anysearch'));
    expect(
      (freeAnysearch?.headers as Record<string, string> | undefined)?.authorization,
    ).toBeUndefined();

    // hybrid: free members + opted-in keyed, anysearch once (keyed)
    const hybridRoutes = {
      ...FREE_ROUTES,
      'api.tavily.com': { text: JSON.stringify({ results: [] }) },
    };
    const hybrid = makeInnerFetch(hybridRoutes);
    const hybridOutcome = await runSearchBoostFusion(
      { query: 'q', pool: 'hybrid' },
      defaultDeps({ innerFetch: hybrid.innerFetch, loadConfig: () => ALL_KEYS_ENABLED }),
    );
    const anysearchCalls = hybrid.calls.filter((c) => c.url.includes('anysearch'));
    expect(anysearchCalls.length).toBe(1); // deduped — the free+api member runs ONCE (keyed)
    expect((anysearchCalls[0]?.headers as Record<string, string> | undefined)?.authorization).toBe(
      'Bearer any',
    );
    expect(hybridOutcome.engines).toContain('bing');
  });

  it('partial opt-in matrix: an enabled tavily plus a merely-STORED brave key → api pool runs tavily only', async () => {
    const cfg: SearchConfig = {
      tavilyApiKey: 'tvly',
      braveApiKey: 'BSA-stored-but-not-enabled',
      enabledApiEngines: ['tavily'],
    };
    const { innerFetch, calls } = makeInnerFetch({
      'api.tavily.com': {
        text: JSON.stringify({ results: [{ title: 't', url: 'https://api.example.com/1' }] }),
      },
    });
    const outcome = await runSearchBoostFusion(
      { query: 'q', pool: 'api' },
      defaultDeps({ innerFetch, loadConfig: () => cfg }),
    );
    expect(outcome.engines).toEqual(['tavily']);
    expect(calls.some((c) => c.url.includes('brave'))).toBe(false);
  });

  it('explicit pool:"api" runs ONLY opted-in keyed providers, with credentials', async () => {
    const routes = {
      'api.tavily.com': {
        text: JSON.stringify({ results: [{ title: 't', url: 'https://api.example.com/1' }] }),
      },
      'api.search.brave.com': { status: 503, text: '' },
      'api.exa.ai': { status: 503, text: '' },
      anysearch: { text: JSON.stringify({ code: 0, data: { results: [] } }) },
      'api.bochaai.com': { text: JSON.stringify({ code: 200, data: { webPages: { value: [] } } }) },
    };
    const { innerFetch, calls } = makeInnerFetch(routes);
    const outcome = await runSearchBoostFusion(
      { query: 'q', pool: 'api' },
      defaultDeps({ innerFetch, loadConfig: () => ALL_KEYS_ENABLED }),
    );
    expect(outcome.mode).toBe('fusion');
    // No keyless provider slipped in
    expect(calls.some((c) => c.url.includes('www.bing.com'))).toBe(false);
    expect(calls.some((c) => c.url.includes('www.baidu.com'))).toBe(false);
    // Keyed providers dispatched WITH credentials
    const tavilyCall = calls.find((c) => c.url.includes('tavily'));
    expect(JSON.parse(String(tavilyCall?.body ?? '{}')).api_key).toBe('tvly');
    const anysearchCall = calls.find((c) => c.url.includes('anysearch'));
    expect((anysearchCall?.headers as Record<string, string> | undefined)?.authorization).toBe(
      'Bearer any',
    );
  });

  it('registry gating: bocha needs key AND explicit opt-in; builtin SearXNG joins the keyless pool when ready', () => {
    const registry = buildSearchBoostEngineRegistry({
      keys: { tavily: 'k' },
      enabledApiEngines: new Set(),
      searxngBuiltinAvailable: true,
    });
    const pool = resolveFusionPool(registry, 'auto');
    expect(pool.engineNames).toEqual([
      'searxng-builtin',
      'bing',
      'brave-web',
      'ddg',
      'yahoo',
      'exa-free',
      'anysearch',
      'baidu',
      'sogou',
    ]);
    expect(pool.preferred).toBe(true);
  });

  it('preferred (45s budget class): builtin SearXNG when available; bocha when enabled in auto/api, never in pure free', () => {
    const searxngOnly = buildSearchBoostEngineRegistry({
      keys: {},
      enabledApiEngines: new Set(),
      searxngBuiltinAvailable: true,
    });
    expect(resolveFusionPool(searxngOnly, 'auto').preferred).toBe(true);

    const bochaEnabled = buildSearchBoostEngineRegistry({
      keys: { bocha: 'k' },
      enabledApiEngines: new Set(['bocha']),
    });
    expect(resolveFusionPool(bochaEnabled, 'free').preferred).toBe(false); // NOT in the locked free pool
    expect(resolveFusionPool(bochaEnabled, 'auto').preferred).toBe(true); // collaborates in auto when enabled
    expect(resolveFusionPool(bochaEnabled, 'api').preferred).toBe(true); // legitimately joined the api run
    const emptyApi = resolveFusionPool(
      buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() }),
      'api',
    );
    expect(emptyApi.engineNames).toEqual([]);
    expect(emptyApi.warnings[0]).toContain('无隐式回退');
  });

  it('stored key alone never creates an API engine (bocha/tavily/brave/exa/anysearch-keyed)', () => {
    const registry = buildSearchBoostEngineRegistry({
      keys: { tavily: 'k', brave: 'k', exa: 'k', anysearch: 'k', bocha: 'k' },
      enabledApiEngines: new Set(),
    });
    expect(Object.keys(registry).sort()).toEqual([
      'anysearch',
      'baidu',
      'bing',
      'brave-web',
      'ddg',
      'exa-free',
      'sogou',
      'yahoo',
    ]);
    expect(registry.anysearch.kind).toBe('free'); // anonymous manifestation only
  });

  it('a stored-but-NOT-enabled anysearch key stays anonymous even in a hybrid pool run (pool param cannot flip a key on)', async () => {
    const { innerFetch, calls } = makeInnerFetch(FREE_ROUTES);
    const cfg: SearchConfig = { anysearchApiKey: 'super-secret' };
    await runSearchBoostFusion(
      { query: 'q', pool: 'hybrid' },
      defaultDeps({ innerFetch, loadConfig: () => cfg }),
    );
    const anysearchCall = calls.find((c) => c.url.includes('anysearch'));
    expect(
      (anysearchCall?.headers as Record<string, string> | undefined)?.authorization,
    ).toBeUndefined();
  });
});

// ── Fusion behavior ──

describe('fusion outcome (cross-engine unique results, consensus, provenance)', () => {
  function fullRoutes(q = 'q') {
    return makeInnerFetch({
      'www.bing.com': { text: BING_HTML(q) },
      duckduckgo: { text: DDG_HTML(q) },
      'search.yahoo.com': { text: YAHOO_EMPTY },
      'mcp.exa.ai': {},
      anysearch: { text: JSON.stringify({ code: 0, data: { results: [] } }) },
      'www.baidu.com': { text: '<html><div id="content_left"></div></html>' },
    });
  }

  it('parallel engines merge: consensus URL first, contributing engines on the hit, uniques kept', async () => {
    const { innerFetch } = fullRoutes();
    const outcome = await runSearchBoostFusion({ query: 'q' }, defaultDeps({ innerFetch }));
    expect(outcome.mode).toBe('fusion');
    expect(outcome.hits.length).toBeGreaterThanOrEqual(3);
    const shared = outcome.hits.find((h) => h.url === 'https://shared.example.com/x');
    expect(shared).toBeDefined();
    expect(shared?.engines).toEqual(['bing', 'ddg']); // contribution trail
    expect(shared?.engine).toBe('ddg'); // primary = max contribution (ddg's weight > bing's)
    expect(outcome.hits[0]?.url).toBe('https://shared.example.com/x'); // consensus outranks uniques
    expect(outcome.engines).toEqual(['bing', 'ddg', 'anysearch']); // anysearch answered with 0 rows = success
  });

  it('site: filters apply locally; HTML engines get the site: form back (upstream runEngine protocol)', async () => {
    const { innerFetch, calls } = fullRoutes();
    const outcome = await runSearchBoostFusion(
      { query: 'q site:shared.example.com' },
      defaultDeps({ innerFetch }),
    );
    expect(outcome.hits.every((h) => h.url.includes('shared.example.com'))).toBe(true);
    expect(outcome.hits.length).toBe(1);
    const bingCall = calls.find((c) => c.url.includes('www.bing.com/search'));
    // preprocess strips site: from the cleaned query, then the dispatcher
    // re-prepends it for HTML engines — the LOCAL filter is the backstop.
    expect(bingCall?.url).toContain(encodeURIComponent('site:shared.example.com q'));
  });

  it('OR query splits into variants (tier-capped); each variant is actually searched', async () => {
    const { innerFetch, calls } = fullRoutes();
    const outcome = await runSearchBoostFusion({ query: '甲 OR 乙' }, defaultDeps({ innerFetch }));
    expect(outcome.variants).toEqual(['甲', '乙']); // default tier medium = 2 variants
    const bingQueries = calls
      .filter((c) => c.url.includes('www.bing.com/search'))
      .map((c) => decodeURIComponent(c.url));
    expect(bingQueries.some((u) => u.includes('甲'))).toBe(true);
    expect(bingQueries.some((u) => u.includes('乙'))).toBe(true);
  });

  it('partial failure: failed engines ride failures with classified reason; survivors still deliver hits', async () => {
    // yahoo 403 + ddg unrouted (network fail) — bing still answers
    const failing = makeInnerFetch({
      'www.bing.com': { text: BING_HTML('q') },
      'search.yahoo.com': { status: 403, text: '' },
      'mcp.exa.ai': {},
      anysearch: { text: JSON.stringify({ code: 0, data: { results: [] } }) },
      'www.baidu.com': { text: '<html><div id="content_left"></div></html>' },
    });
    const outcome = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch: failing.innerFetch }),
    );
    expect(outcome.hits.length).toBeGreaterThan(0);
    const yahoo = outcome.failures.find((f) => f.engine === 'yahoo');
    expect(yahoo?.reason).toBe('http');
    const ddg = outcome.failures.find((f) => f.engine === 'ddg');
    expect(ddg?.reason).toBe('network');
    expect(outcome.warnings?.some((w) => w.includes('yahoo'))).toBe(true);
  });

  it('all engines failing → empty hits + all-engine failures; NOT cached (transient outage)', async () => {
    const { innerFetch, calls } = makeInnerFetch({
      'www.bing.com': { status: 503, text: '' },
      'cn.bing.com': { status: 503, text: '' },
      'search.brave.com': { status: 503, text: '' },
      duckduckgo: { status: 503, text: '' },
      'search.yahoo.com': { status: 503, text: '' },
      'mcp.exa.ai': { status: 503, text: '' },
      anysearch: { status: 503, text: '' },
      'www.baidu.com': { status: 503, text: '' },
      'www.sogou.com': { status: 503, text: '' },
    });
    const cache = createSearchResultCache<SearchChainOutcome>();
    const deps = defaultDeps({ innerFetch, cache });
    const outcome = await runSearchBoostFusion({ query: 'q' }, deps);
    expect(outcome.hits).toEqual([]);
    expect(outcome.failures.length).toBe(8);
    expect(outcome.unattempted).toBeUndefined();
    expect(cache.size).toBe(0);
    // second call re-fires (not sticky)
    await runSearchBoostFusion({ query: 'q' }, deps);
    expect(calls.length).toBeGreaterThan(8);
  });

  it('genuine empty (a succeeding engine with 0 rows) IS cached — distinct from all-fail', async () => {
    const { innerFetch } = makeInnerFetch({
      'www.bing.com': { status: 503, text: '' },
      duckduckgo: { status: 503, text: '' },
      'search.yahoo.com': { status: 503, text: '' },
      // exa-free 3-step returns empty content → succeeds with 0 rows
      'mcp.exa.ai': {},
      anysearch: { status: 503, text: '' },
      'www.baidu.com': { status: 503, text: '' },
    });
    const exaFetch: SearchBoostInnerFetch = async (url, init = {}) => {
      if (!url.includes('mcp.exa.ai')) return innerFetch(url, init);
      const body = JSON.parse(String(init.body ?? '{}')) as { method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: { 'mcp-session-id': 's1' },
        });
      }
      if (body.method?.startsWith('notifications')) return new Response('', { status: 202 });
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: { content: [{ type: 'text', text: '' }] },
        }),
        { status: 200 },
      );
    };
    const cache = createSearchResultCache<SearchChainOutcome>();
    const first = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch: exaFetch, cache }),
    );
    expect(first.hits).toEqual([]);
    expect(first.engines).toEqual(['exa-free']); // one engine genuinely answered
    expect(cache.size).toBe(1);
    const second = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch: exaFetch, cache }),
    );
    expect(second.fromCache).toBe(true);
  });
});

// ── Budget exhaustion ──

describe('budget exhaustion → unattempted (never empty success)', () => {
  it('a 1-call budget dispatches exactly one engine; the rest surface as unattempted, not failures', async () => {
    const { innerFetch, calls } = makeInnerFetch({
      'www.bing.com': { text: BING_HTML('q') },
      duckduckgo: { text: DDG_HTML('q') },
      'search.yahoo.com': { text: YAHOO_EMPTY },
      'mcp.exa.ai': {},
      anysearch: { text: JSON.stringify({ code: 0, data: { results: [] } }) },
      'www.baidu.com': { text: '<html><div id="content_left"></div></html>' },
    });
    const outcome = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch, httpBudget: 1 }),
    );
    expect(outcome.hits.length).toBeGreaterThan(0); // bing's hits
    expect(outcome.unattempted).toEqual([
      'brave-web',
      'ddg',
      'yahoo',
      'exa-free',
      'anysearch',
      'baidu',
      'sogou',
    ]);
    expect(outcome.failures.find((f) => f.engine === 'ddg')).toBeUndefined(); // not framed as failures
    expect(calls.length).toBe(1); // exactly one physical call
  });
});

// ── Cache identity ──

describe('cache identity (mode/filters/credential generation; never key material)', () => {
  it('same request → shared cache entry (one physical fan-out); different filters → distinct entries', async () => {
    const routes = FREE_ROUTES;
    const first = makeInnerFetch(routes);
    const cache = createSearchResultCache<SearchChainOutcome>();
    const deps = defaultDeps({ innerFetch: first.innerFetch, cache });
    const a = await runSearchBoostFusion({ query: 'q' }, deps);
    expect(a.fromCache).toBeUndefined();
    const callCountAfterFirst = first.calls.length;
    const b = await runSearchBoostFusion({ query: 'q' }, deps);
    expect(b.fromCache).toBe(true);
    expect(first.calls.length).toBe(callCountAfterFirst); // zero new physical calls

    const second = makeInnerFetch(routes);
    const c = await runSearchBoostFusion(
      { query: 'q', includeDomains: ['shared.example.com'] },
      defaultDeps({ innerFetch: second.innerFetch, cache }),
    );
    expect(c.fromCache).toBeUndefined(); // filters change identity → fresh run
    expect(c.hits.every((h) => h.url.includes('shared.example.com'))).toBe(true);
  });

  it('credential generation: key rotation on the SAME provider never reuses the previous account’s cached run', async () => {
    const withKeyA: SearchConfig = {
      tavilyApiKey: 'account-A',
      enabledApiEngines: ['tavily'],
    };
    const withKeyB: SearchConfig = { ...withKeyA, tavilyApiKey: 'account-B' };

    const routesA = {
      'www.bing.com': { text: BING_HTML('q') },
      duckduckgo: { text: DDG_HTML('q') },
      'search.yahoo.com': { text: YAHOO_EMPTY },
      'mcp.exa.ai': {},
      anysearch: { text: JSON.stringify({ code: 0, data: { results: [] } }) },
      'www.baidu.com': { text: '<html><div id="content_left"></div></html>' },
      'api.tavily.com': {
        text: JSON.stringify({
          results: [{ title: 'A 结果', url: 'https://tavily.example.com/a' }],
        }),
      },
    };
    const cache = createSearchResultCache<SearchChainOutcome>();
    const runA = makeInnerFetch(routesA);
    // pool:'hybrid' so the enabled keyed engine actually participates
    const a = await runSearchBoostFusion(
      { query: 'q', pool: 'hybrid' },
      defaultDeps({ innerFetch: runA.innerFetch, cache, loadConfig: () => withKeyA }),
    );
    expect(a.hits.some((h) => h.url.includes('tavily.example.com'))).toBe(true);

    // Same query, same engine set, DIFFERENT credential → different generation:
    // no cache reuse and no shared flight — a fresh physical run must happen.
    const runB = makeInnerFetch({
      ...routesA,
      'api.tavily.com': {
        text: JSON.stringify({
          results: [{ title: 'B 结果', url: 'https://tavily.example.com/b' }],
        }),
      },
    });
    const b = await runSearchBoostFusion(
      { query: 'q', pool: 'hybrid' },
      defaultDeps({ innerFetch: runB.innerFetch, cache, loadConfig: () => withKeyB }),
    );
    expect(b.fromCache).toBeUndefined();
    expect(runB.calls.some((c) => c.url.includes('tavily'))).toBe(true); // physically re-dispatched
    expect(b.hits.some((h) => h.url.includes('tavily.example.com/b'))).toBe(true);

    // The fingerprint itself never carries plaintext key material.
    expect(JSON.stringify(cache)).not.toContain('account-A');
    expect(JSON.stringify(cache)).not.toContain('account-B');
  });

  it('same-config callers coalesce onto one physical run (cancellation isolation is covered by its own describe)', async () => {
    const cache = createSearchResultCache<SearchChainOutcome>();
    const a = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({
        innerFetch: makeInnerFetch(FREE_ROUTES).innerFetch,
        cache,
        loadConfig: () => ({ tavilyApiKey: 'k' }),
      }),
    );
    const sameConfig = makeInnerFetch(FREE_ROUTES);
    const b = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({
        innerFetch: sameConfig.innerFetch,
        cache,
        loadConfig: () => ({ tavilyApiKey: 'k' }),
      }),
    );
    expect(b.fromCache).toBe(true); // identical credential generation → shared entry
    expect(sameConfig.calls.length).toBe(0);
  });

  it('credentialFingerprint: live keys rotate the token; inert stored keys do NOT; no plaintext leaks', () => {
    const base: SearchConfig = {};
    const live = (key: string): SearchConfig => ({
      ...base,
      tavilyApiKey: key,
      enabledApiEngines: ['tavily'],
    });
    const a1 = credentialFingerprint(live('account-A'));
    const a2 = credentialFingerprint(live('account-A'));
    const b1 = credentialFingerprint(live('account-B'));
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);
    expect(a1).not.toContain('account-A');
    // A stored-but-not-enabled key can never be sent → no generation change
    expect(credentialFingerprint({ ...base, tavilyApiKey: 'inert' })).toBe('none');
    expect(credentialFingerprint(base)).toBe('none');
  });

  it('an INERT stored key does not flush strictly-keyless cache/flight identity (rotation only when sent)', async () => {
    const cache = createSearchResultCache<SearchChainOutcome>();
    const cfgA: SearchConfig = { bochaApiKey: 'inert-key-A' };
    const first = makeInnerFetch(FREE_ROUTES);
    await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch: first.innerFetch, cache, loadConfig: () => cfgA }),
    );
    // Rotate the INERT key — the free pool never sends it, so the identity
    // must not rotate: the second run rides the cache with zero dispatch.
    const cfgB: SearchConfig = { bochaApiKey: 'inert-key-B' };
    const second = makeInnerFetch(FREE_ROUTES);
    const b = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch: second.innerFetch, cache, loadConfig: () => cfgB }),
    );
    expect(b.fromCache).toBe(true);
    expect(second.calls.length).toBe(0);
  });

  it('an ENABLED anysearch key rotated in a FREE run does not flush the keyless identity (anonymous route ignores it)', async () => {
    const cache = createSearchResultCache<SearchChainOutcome>();
    // anysearch keyed-ready (key + enabled) — a locked FREE-pool run executes it
    // anonymously, so its key is inert there and must not rotate identity.
    const cfgA: SearchConfig = { anysearchApiKey: 'any-A', enabledApiEngines: ['anysearch'] };
    const first = makeInnerFetch(FREE_ROUTES);
    await runSearchBoostFusion(
      { query: 'q', pool: 'free' },
      defaultDeps({ innerFetch: first.innerFetch, cache, loadConfig: () => cfgA }),
    );
    const cfgB: SearchConfig = { ...cfgA, anysearchApiKey: 'any-B' };
    const second = makeInnerFetch(FREE_ROUTES);
    const b = await runSearchBoostFusion(
      { query: 'q', pool: 'free' },
      defaultDeps({ innerFetch: second.innerFetch, cache, loadConfig: () => cfgB }),
    );
    expect(b.fromCache).toBe(true);
    expect(second.calls.length).toBe(0);
    // The same rotation in a HYBRID run (where the key IS sent) must flush:
    const hybridA = makeInnerFetch({ ...FREE_ROUTES, 'api.tavily.com': { status: 503, text: '' } });
    await runSearchBoostFusion(
      { query: 'qh', pool: 'hybrid' },
      defaultDeps({ innerFetch: hybridA.innerFetch, cache, loadConfig: () => cfgA }),
    );
    const hybridB = makeInnerFetch({ ...FREE_ROUTES, 'api.tavily.com': { status: 503, text: '' } });
    const hb = await runSearchBoostFusion(
      { query: 'qh', pool: 'hybrid' },
      defaultDeps({ innerFetch: hybridB.innerFetch, cache, loadConfig: () => cfgB }),
    );
    expect(hb.fromCache).toBeUndefined();
    expect(hybridB.calls.length).toBeGreaterThan(0);
  });

  it('two different disabledFreeEngines pools never share a cache entry', async () => {
    const cache = createSearchResultCache<SearchChainOutcome>();
    const a = makeInnerFetch(FREE_ROUTES);
    const runA = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({
        innerFetch: a.innerFetch,
        cache,
        loadConfig: () => ({ disabledFreeEngines: ['ddg'] }),
      }),
    );
    expect(runA.fromCache).toBeUndefined();
    const b = makeInnerFetch(FREE_ROUTES);
    const runB = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({
        innerFetch: b.innerFetch,
        cache,
        loadConfig: () => ({ disabledFreeEngines: ['yahoo'] }),
      }),
    );
    expect(runB.fromCache).toBeUndefined(); // different active engine set → fresh run
    expect(b.calls.some((c) => c.url.includes('duckduckgo'))).toBe(true);
  });

  it('CR fix: limit is part of the cache identity — a small-limit run cannot poison larger limits', async () => {
    const routes = FREE_ROUTES;
    const first = makeInnerFetch(routes);
    const cache = createSearchResultCache<SearchChainOutcome>();
    const small = await runSearchBoostFusion(
      { query: 'q', limit: 1 },
      defaultDeps({ innerFetch: first.innerFetch, cache }),
    );
    expect(small.hits.length).toBe(1); // selection-capped at 1
    const second = makeInnerFetch(routes);
    const full = await runSearchBoostFusion(
      { query: 'q' },
      defaultDeps({ innerFetch: second.innerFetch, cache }),
    );
    expect(full.fromCache).toBeUndefined(); // different limit → fresh run
    expect(full.hits.length).toBeGreaterThan(1);
  });
});

// ── Waiter-isolated cancellation ──

describe('cross-caller cancellation isolation (same word, different callers)', () => {
  function deferredRoutes() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const innerFetch: SearchBoostInnerFetch = async (url, init = {}) => {
      if (url.includes('www.bing.com')) {
        await gate; // hold bing until the test releases
        return new Response(BING_HTML('q'), { status: 200 });
      }
      // everyone else fails fast
      void init;
      throw new Error('network fail');
    };
    return { innerFetch, release };
  }

  it('one waiter aborting does NOT kill the shared run — the other waiter still gets the result', async () => {
    const { innerFetch, release } = deferredRoutes();
    const cache = createSearchResultCache<SearchChainOutcome>();
    const deps = defaultDeps({ innerFetch, cache });

    const callerA = runSearchBoostFusion({ query: 'q' }, deps); // stays
    await Promise.resolve(); // let the flight start
    const controllerB = new AbortController();
    const callerB = runSearchBoostFusion({ query: 'q' }, { ...deps, signal: controllerB.signal }); // joins
    await Promise.resolve();
    controllerB.abort(); // B leaves — A must be unaffected

    const b = await callerB;
    expect(b.cancelled).toBe(true);
    expect(b.hits).toEqual([]);

    release();
    const a = await callerA;
    expect(a.cancelled).toBeUndefined();
    expect(a.hits.length).toBeGreaterThan(0);
  });

  it('ALL waiters aborting kills the shared run; a cancelled run is never cached', async () => {
    const { innerFetch, release } = deferredRoutes();
    const cache = createSearchResultCache<SearchChainOutcome>();
    const deps = defaultDeps({ innerFetch, cache });

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const callerA = runSearchBoostFusion({ query: 'q' }, { ...deps, signal: controllerA.signal });
    await Promise.resolve();
    const callerB = runSearchBoostFusion({ query: 'q' }, { ...deps, signal: controllerB.signal });
    await Promise.resolve();
    controllerA.abort();
    controllerB.abort(); // last waiter leaves → flight controller aborts

    const [a, b] = await Promise.all([callerA, callerB]);
    expect(a.cancelled).toBe(true);
    expect(b.cancelled).toBe(true);
    expect(cache.size).toBe(0);

    // A late settle after full cancellation must not publish a cache entry
    release();
    await new Promise((r) => setTimeout(r, 5));
    expect(cache.size).toBe(0);
  });
});
