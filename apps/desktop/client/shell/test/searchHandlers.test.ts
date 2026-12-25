/**
 * web_search handler tests (Story 3.6 WP4 / design D9; 10-11 pools child:
 * two production paths).
 *
 * ZERO network: the handler runs with injected config loader + probe + fetcher
 * (sequential path) / innerFetch (fusion path) stubs and a zero-interval gate.
 * Locks: param coercion + clamping (incl. the fusion params), the two-path
 * dispatch (explicit engineOrder = sequential first-hit-wins; absent order =
 * parallel fusion), hit output format (engine-tagged markdown), the all-fail
 * friendly summary, degraded/unattempted notes, and never-throws on every
 * failure path (R8).
 *
 * electron + configIpc db-imports + logger mocked (searchHandlers imports
 * searchConfig → configIpc transitively); research modules themselves are REAL
 * so the handler → chain/runner → provider path runs end-to-end against
 * fixtures.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  handle,
  safeStorage,
  setProxy,
  reindexAll,
  reindexAllCraft,
  reindexAssetCards,
  reindexAllSettingMd,
  getProjectById,
  getProject,
  getDb,
  warn,
  info,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  setProxy: vi.fn().mockResolvedValue(undefined),
  reindexAll: vi.fn(),
  reindexAllCraft: vi.fn(),
  reindexAssetCards: vi.fn(),
  reindexAllSettingMd: vi.fn(),
  getProjectById: vi.fn(),
  getProject: vi.fn(),
  getDb: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  session: { defaultSession: { setProxy } },
  net: { fetch: vi.fn() },
}));
vi.mock('../main/db/closureIndexer', () => ({ reindexAll }));
vi.mock('../main/db/closureCraftIndexer', () => ({ reindexAllCraft }));
vi.mock('../main/db/assetCardsIndexer', () => ({ reindexAssetCards }));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd }));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({ getProjectById, getProject }));
vi.mock('@closure/storage-engine/db', () => ({ getDb }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info }) }));

import { EngineGate, createSearchResultCache } from '@closure/shell-core/research/netGuard';
import type { EngineFetchResult, EngineFetcher } from '@closure/media-research/research/searchEngines';
import type { SearchChainOutcome } from '@closure/media-research/research/searchChain';
import type { SearchBoostInnerFetch } from '@closure/media-research/research/searchBoostTransport';
import { resetSearchBoostFlightsForTest } from '@closure/media-research/research/searchBoostRunner';
import type { SearchConfig } from '@closure/shared-contracts';
import {
  coerceSearchParams,
  createWebSearchHandler,
  formatAllFailOutput,
  formatSearchOutput,
  runWebSearchCore,
  webSearchHandler,
} from '../main/ipc/toolHandlers/searchHandlers';

// ── Fixtures ──

const BING_HTML = `<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/amiya">阿米娅 - 萌娘百科</a></h2><div class="b_caption"><p>阿米娅是《明日方舟》的主角。</p></div></li></ol>`;
const BAIDU_HTML = `<div id="content_left"><div class="result c-container"><h3><a href="http://www.baidu.com/link?url=b">明日方舟</a></h3><div class="c-abstract">策略手游。</div></div></div>`;
const BING_CAPTCHA_HTML = '<div class="captcha">Verify that you are not a robot</div>';
const BRAVE_WEB_HTML = `<html><body><div class="snippet" data-type="web"><a href="https://brave.example.com/amiya"><div class="title">Brave 阿米娅</div></a><div class="snippet-description">来自 Brave Web 的摘要</div></div></body></html>`;

function ctx(params: Record<string, unknown>, signal?: AbortSignal) {
  return {
    params,
    projectDir: '/proj/alpha',
    sessionId: 's1',
    abort: signal ?? new AbortController().signal,
  };
}

/** Sequential-path fetcher fixture. */
function bingFetcher(text = BING_HTML): EngineFetcher {
  return async () => ({ status: 200, ok: true, text }) as EngineFetchResult;
}

/** Fusion-path innerFetch fixture: full free-pool routes; per-needle overrides. */
function fusionInnerFetch(
  overrides: Record<
    string,
    { status?: number; text?: string; headers?: Record<string, string> }
  > = {},
) {
  const calls: Array<{ url: string; body?: unknown; headers?: unknown }> = [];
  const defaultRoutes: Record<
    string,
    { status?: number; text?: string; headers?: Record<string, string> }
  > = {
    'www.bing.com/search': { text: BING_HTML },
    'search.brave.com': { text: '<html><body>no results</body></html>' },
    'html.duckduckgo.com': { text: '<html><body>no results</body></html>' },
    'search.yahoo.com': { text: '<html><body>no results</body></html>' },
    'www.baidu.com': { text: '<html><div id="content_left"></div></html>' },
    'www.sogou.com': { text: '<html><div class="results"></div></html>' },
    anysearch: { text: JSON.stringify({ code: 0, data: { results: [] } }) },
  };
  let exaStep = 0;
  const innerFetch: SearchBoostInnerFetch = async (url, init = {}) => {
    calls.push({ url, body: init.body, headers: init.headers });
    // Defaults first, then overrides (same needle → override wins).
    const routes = { ...defaultRoutes, ...overrides };
    for (const [needle, value] of Object.entries(routes)) {
      if (url.includes(needle)) {
        return new Response(value.text ?? '', {
          status: value.status ?? 200,
          headers: value.headers ?? {},
        });
      }
    }
    if (url.includes('mcp.exa.ai')) {
      exaStep += 1;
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
    }
    throw new Error(`network fail: ${url}`);
  };
  return { innerFetch, calls };
}

interface HandlerDepsOverrides {
  config?: SearchConfig;
  fetcher?: EngineFetcher;
  innerFetch?: SearchBoostInnerFetch;
}

function defaultDeps(overrides: HandlerDepsOverrides = {}) {
  return {
    deps: {
      loadConfig: () => overrides.config ?? {},
      fetcher: overrides.fetcher ?? bingFetcher(),
      innerFetch: overrides.innerFetch,
      gate: new EngineGate(0),
      cache: createSearchResultCache<SearchChainOutcome>({ now: () => 0 }),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSearchBoostFlightsForTest();
});

// ── Param coercion ──

describe('coerceSearchParams', () => {
  it('extracts query + clamps limit into [1, 30]', () => {
    expect(coerceSearchParams({ query: ' 阿米娅 ', limit: 99 })).toEqual({
      query: ' 阿米娅 ',
      limit: 30,
    });
    expect(coerceSearchParams({ query: 'x', limit: 0 })).toEqual({ query: 'x', limit: 1 });
    expect(coerceSearchParams({ query: 'x', limit: 3.7 })).toEqual({ query: 'x', limit: 4 });
    expect(coerceSearchParams({ query: 'x' })).toEqual({ query: 'x' });
    // limit coerces even without a query — the handler guards the query first.
    expect(coerceSearchParams({ limit: 5 })).toEqual({ limit: 5 });
  });

  it('10-11 pools: fusion params — queries (≤3), domains, ranking, pool', () => {
    expect(coerceSearchParams({ query: 'x', queries: ['a', 'b', 'c', 'd'] })).toMatchObject({
      queries: ['a', 'b', 'c'],
    });
    expect(coerceSearchParams({ query: 'x', queries: [] })).toMatchObject({ queries: undefined });
    expect(coerceSearchParams({ query: 'x', queries: ['a', 42] })).toMatchObject({
      queries: ['a'],
    });
    expect(
      coerceSearchParams({
        query: 'x',
        includeDomains: ['github.com'],
        excludeDomains: ['twitter.com'],
      }),
    ).toMatchObject({
      includeDomains: ['github.com'],
      excludeDomains: ['twitter.com'],
    });
    expect(coerceSearchParams({ query: 'x', ranking: 'research', pool: 'hybrid' })).toMatchObject({
      ranking: 'research',
      pool: 'hybrid',
    });
    expect(coerceSearchParams({ query: 'x', ranking: 'bogus', pool: 'bogus' })).toMatchObject({
      ranking: undefined,
      pool: undefined,
    });
  });

  it('CR fix: garbage domain-filter entries are dropped at the boundary (no phantom engine failure)', () => {
    expect(
      coerceSearchParams({ query: 'x', includeDomains: ['github.com', '!!', 'http://'] }),
    ).toMatchObject({
      includeDomains: ['github.com'],
    });
    expect(coerceSearchParams({ query: 'x', includeDomains: ['!!'] })).toMatchObject({
      includeDomains: undefined,
    });
  });
});

// ── Formatting ──

describe('formatSearchOutput / formatAllFailOutput', () => {
  it('hit list carries title + engine tag + url + snippet', () => {
    const out = formatSearchOutput('阿米娅', [
      {
        title: '阿米娅 - 萌娘百科',
        url: 'https://example.com/amiya',
        snippet: '主角',
        engine: 'bing',
      },
    ]);
    expect(out).toContain('「阿米娅」的 web 搜索结果（1 条）');
    expect(out).toContain('1. **阿米娅 - 萌娘百科**（bing）');
    expect(out).toContain('https://example.com/amiya');
    expect(out).toContain('主角');
  });

  it('fusion hits show all contributing engines (bing+ddg) with the primary as engine', () => {
    const out = formatSearchOutput('阿米娅', [
      {
        title: '共同结果',
        url: 'https://example.com/x',
        snippet: '',
        engine: 'ddg',
        engines: ['bing', 'ddg'],
      },
    ]);
    expect(out).toContain('（bing+ddg）');
  });

  it('all-fail summary lists per-engine reasons + actionable advice', () => {
    const out = formatAllFailOutput('阿米娅', [
      { engine: 'bing', reason: 'timeout', detail: '请求超时' },
      { engine: 'baidu', reason: 'anti-bot', detail: '验证码' },
    ]);
    expect(out).toContain('所有搜索引擎均不可用');
    expect(out).toContain('- bing（请求超时）：请求超时');
    expect(out).toContain('- baidu（触发反爬/验证码拦截）：验证码');
    expect(out).toContain('建议');
  });

  it('unattempted engines are reported as budget exhaustion, NOT as no-results', () => {
    const out = formatAllFailOutput('q', [], ['yahoo', 'exa-free']);
    expect(out).toContain('yahoo、exa-free：本轮请求预算已耗尽，未实际调用（不是「无结果」）');
  });
});

// ── Sequential path (explicit engineOrder — legacy first-hit-wins) ──

describe('web_search handler — explicit engineOrder (sequential)', () => {
  it('explicit order walks first-hit-wins over the ONE-registry adapters (www.bing.com upstream protocol)', async () => {
    const calls: string[] = [];
    const fetcher: EngineFetcher = async (url) => {
      calls.push(url);
      return { status: 200, ok: true, text: BING_HTML };
    };
    const { deps } = defaultDeps({ config: { engineOrder: ['bing'] }, fetcher });
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅', limit: 1 }));

    expect(result.title).toBe('web_search: 阿米娅');
    expect(result.metadata).toMatchObject({
      query: '阿米娅',
      count: 1,
      engine: 'bing',
      mode: 'sequential',
    });
    expect(result.output).toContain('1. **阿米娅 - 萌娘百科**（bing）');
    expect(calls).toEqual([
      `https://www.bing.com/search?q=${encodeURIComponent('阿米娅')}&count=10`,
    ]);
  });

  it('degrades bing(captcha) → baidu(hit); output notes the skipped engine', async () => {
    const fetcher: EngineFetcher = async (url) => {
      if (url.includes('bing.com')) {
        return { status: 200, ok: true, text: BING_CAPTCHA_HTML };
      }
      return { status: 200, ok: true, text: BAIDU_HTML };
    };
    const { deps } = defaultDeps({ config: { engineOrder: ['bing', 'baidu'] }, fetcher });
    const result = await createWebSearchHandler(deps)(ctx({ query: '明日方舟' }));

    expect(result.metadata).toMatchObject({ query: '明日方舟', engine: 'baidu' });
    expect(result.output).toContain('（baidu）');
    expect(result.output).toContain('注：以下引擎已自动跳过——bing（触发反爬/验证码拦截）');
  });

  it('all listed engines fail → friendly per-engine summary, count 0, never throws', async () => {
    const fetcher: EngineFetcher = async () => ({ status: 403, ok: false, text: 'denied' });
    const { deps } = defaultDeps({ config: { engineOrder: ['bing', 'baidu', 'ddg'] }, fetcher });
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅' }));

    expect(result.metadata).toMatchObject({ query: '阿米娅', count: 0 });
    expect(result.output).toContain('所有搜索引擎均不可用');
    expect(result.output).toContain('- bing（HTTP 状态异常）');
    const failures = (result.metadata as { failures: { engine: string }[] }).failures.map(
      (f) => f.engine,
    );
    expect(failures).toEqual(['bing', 'baidu', 'ddg']);
  });

  it('explicit engineOrder honors brave-web ahead of bing', async () => {
    const calls: string[] = [];
    const fetcher: EngineFetcher = async (url) => {
      calls.push(url);
      if (url.includes('search.brave.com')) return { status: 200, ok: true, text: BRAVE_WEB_HTML };
      return { status: 200, ok: true, text: BING_HTML };
    };
    const { deps } = defaultDeps({
      config: { engineOrder: ['brave-web', 'bing'] },
      fetcher,
    });
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅' }));

    expect(result.metadata).toMatchObject({
      query: '阿米娅',
      count: 1,
      engine: 'brave-web',
      mode: 'sequential',
    });
    expect((result.metadata as { engines: string[] }).engines).toEqual(['brave-web', 'bing']);
    expect(result.output).toContain('（brave-web）');
    expect(calls[0]).toContain('search.brave.com/search');
  });

  it('engineOrder of only unavailable engines → empty-chain friendly output', async () => {
    const { deps } = defaultDeps({ config: { engineOrder: ['tavily'] } }); // no key → skipped
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅' }));
    expect(result.output).toContain('搜索引擎链为空');
    expect((result.metadata as { engines: string[] }).engines).toEqual([]);
  });
});

// ── Fusion path (absent engineOrder — automatic free-pool parallel search) ──

describe('web_search handler — absent engineOrder (automatic fusion)', () => {
  it('free pool fans out in parallel; consensus hits carry the contributing engines', async () => {
    const { innerFetch, calls } = fusionInnerFetch();
    const { deps } = defaultDeps({ innerFetch });
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅' }));

    expect(result.metadata).toMatchObject({ query: '阿米娅', count: 1, mode: 'fusion' });
    expect(result.output).toContain('（bing）');
    // the free pool really fired (bing + brave-web + ddg + yahoo + exa-free + anysearch + baidu)
    const urls = calls.map((c) => c.url);
    expect(urls.some((u) => u.includes('www.bing.com/search'))).toBe(true);
    expect(urls.some((u) => u.includes('search.brave.com/search'))).toBe(true);
    expect(urls.some((u) => u.includes('html.duckduckgo.com'))).toBe(true);
    expect(urls.some((u) => u.includes('search.yahoo.com'))).toBe(true);
    expect(urls.some((u) => u.includes('mcp.exa.ai'))).toBe(true);
    expect(urls.some((u) => u.includes('api.anysearch.com'))).toBe(true);
    expect(urls.some((u) => u.includes('www.baidu.com'))).toBe(true);
  });

  it('brave-web contributes free-pool hits alongside bing in fusion mode', async () => {
    const { innerFetch, calls } = fusionInnerFetch({
      'search.brave.com': { text: BRAVE_WEB_HTML },
    });
    const { deps } = defaultDeps({ innerFetch });
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅' }));
    expect(calls.some((c) => c.url.includes('search.brave.com/search'))).toBe(true);
    expect(result.metadata).toMatchObject({ query: '阿米娅', mode: 'fusion' });
    expect(result.output).toContain('brave.example.com/amiya');
  });

  it('a throwing loadConfig degrades to the default config (search still runs)', async () => {
    const { innerFetch } = fusionInnerFetch();
    const { deps } = defaultDeps({ innerFetch });
    deps.loadConfig = () => {
      throw new Error('sidecar unreadable');
    };
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅' }));
    expect(result.metadata).toMatchObject({ query: '阿米娅', count: 1, mode: 'fusion' });
  });

  it('same query twice → second run served from cache (fromCache metadata)', async () => {
    let calls = 0;
    const base = fusionInnerFetch();
    const innerFetch: SearchBoostInnerFetch = async (url, init) => {
      calls += 1;
      return base.innerFetch(url, init);
    };
    const { deps } = defaultDeps({ innerFetch });
    const handler = createWebSearchHandler(deps);
    await handler(ctx({ query: '阿米娅' }));
    const callsAfterFirst = calls;
    const second = await handler(ctx({ query: '阿米娅' }));
    expect(calls).toBe(callsAfterFirst); // zero new physical calls
    expect(second.metadata).toMatchObject({ query: '阿米娅', fromCache: true, mode: 'fusion' });
  });

  it('all engines fail → friendly summary across the pool (never throws)', async () => {
    const { innerFetch } = fusionInnerFetch({
      'www.bing.com/search': { status: 503, text: '' },
      'cn.bing.com/search': { status: 503, text: '' },
      'search.brave.com': { status: 503, text: '' },
      'html.duckduckgo.com': { status: 503, text: '' },
      'search.yahoo.com': { status: 503, text: '' },
      'www.baidu.com': { status: 503, text: '' },
      'www.sogou.com': { status: 503, text: '' },
      anysearch: { status: 503, text: '' },
      'mcp.exa.ai': { status: 503, text: '' },
    });
    const { deps } = defaultDeps({ innerFetch });
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅' }));
    expect(result.metadata).toMatchObject({ query: '阿米娅', count: 0 });
    expect(result.output).toContain('所有搜索引擎均不可用');
    expect(result.output).toContain('「设置 → 联网研究」');
    const failures = (result.metadata as { failures: { engine: string }[] }).failures.map(
      (f) => f.engine,
    );
    expect(failures.sort()).toEqual([
      'anysearch',
      'baidu',
      'bing',
      'brave-web',
      'ddg',
      'exa-free',
      'sogou',
      'yahoo',
    ]);
  });

  it('an aborted tool run renders the cancelled friendly output', async () => {
    const { innerFetch } = fusionInnerFetch();
    const { deps } = defaultDeps({ innerFetch });
    const controller = new AbortController();
    controller.abort();
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅' }, controller.signal));
    expect(result.output).toContain('已取消');
    expect(result.metadata).toMatchObject({ query: '阿米娅', count: 0, cancelled: true });
  });

  it('CR fix: run-level warnings surface in the output (empty API pool ≠ all engines unavailable)', async () => {
    const { innerFetch } = fusionInnerFetch();
    // pool:'api' with nothing enabled — truthful warning, no implicit fallback
    const { deps } = defaultDeps({ config: {}, innerFetch });
    const result = await createWebSearchHandler(deps)(ctx({ query: '阿米娅', pool: 'api' }));
    expect(result.metadata).toMatchObject({ query: '阿米娅', count: 0 });
    expect(result.output).toContain('API 池没有已启用且已配置凭据的引擎');
    // The generic all-fail line alone would be a lie here — the warning must
    // ride the OUTPUT, not just metadata.
    expect(result.output).toContain('无隐式回退');
  });

  it('fusion params reach the core: includeDomains filters the merged results', async () => {
    const { innerFetch } = fusionInnerFetch();
    const { deps } = defaultDeps({ innerFetch });
    const result = await createWebSearchHandler(deps)(
      ctx({ query: '阿米娅', includeDomains: ['example.com'] }),
    );
    expect(result.metadata).toMatchObject({ query: '阿米娅', count: 1, mode: 'fusion' });
    expect(result.output).toContain('https://example.com/amiya');
  });

  it('stored keys alone stay strictly keyless; pool:"free" locks keyless; enabled API engines collaborate in auto & respect disabledFreeEngines', async () => {
    const { innerFetch: freeFetch, calls: freeCalls } = fusionInnerFetch();
    const { deps: lockedFreeDeps } = defaultDeps({
      config: {
        tavilyApiKey: 'tvly',
        braveApiKey: 'BSA',
        exaApiKey: 'exa',
        anysearchApiKey: 'any',
        bochaApiKey: 'bocha',
        enabledApiEngines: ['tavily', 'brave', 'exa', 'anysearch', 'bocha'],
      },
      innerFetch: freeFetch,
    });
    const freeResult = await createWebSearchHandler(lockedFreeDeps)(
      ctx({ query: '阿米娅', pool: 'free' }),
    );
    expect(freeResult.metadata).toMatchObject({ query: '阿米娅', mode: 'fusion', count: 1 });
    const credentialedInFree = freeCalls.some((c) => {
      const headers = (c.headers ?? {}) as Record<string, string>;
      return Boolean(
        headers.authorization || headers['x-api-key'] || headers['x-subscription-token'],
      );
    });
    expect(credentialedInFree).toBe(false);
    expect(
      freeCalls.some(
        (c) =>
          c.url.includes('tavily') ||
          c.url.includes('api.search.brave.com') ||
          c.url.includes('bochaai'),
      ),
    ).toBe(false);

    const { innerFetch: autoFetch, calls: autoCalls } = fusionInnerFetch({
      'api.tavily.com': {
        text: JSON.stringify({
          results: [
            {
              title: 'Tavily 阿米娅',
              url: 'https://tavily.example.com/amiya',
              content: '罗德岛公开信息',
            },
          ],
        }),
      },
    });
    const { deps: autoDeps } = defaultDeps({
      config: {
        tavilyApiKey: 'tvly',
        enabledApiEngines: ['tavily'],
        disabledFreeEngines: ['ddg', 'baidu'],
      },
      innerFetch: autoFetch,
    });
    const autoResult = await createWebSearchHandler(autoDeps)(ctx({ query: '阿米娅' }));
    expect(autoResult.metadata).toMatchObject({ query: '阿米娅', mode: 'fusion' });
    expect(autoResult.output).toContain('https://tavily.example.com/amiya');
    expect(autoCalls.some((c) => c.url.includes('api.tavily.com'))).toBe(true);
    expect(autoCalls.some((c) => c.url.includes('html.duckduckgo.com'))).toBe(false);
    expect(autoCalls.some((c) => c.url.includes('www.baidu.com'))).toBe(false);
  });
});

// ── runWebSearchCore (onlineMaterial seam) ──

describe('runWebSearchCore — two-path dispatch', () => {
  it('absent order → fusion mode with empty adapters; explicit order → sequential with adapters', async () => {
    const fusion = fusionInnerFetch();
    const absent = await runWebSearchCore('q', new AbortController().signal, {
      ...defaultDeps({ innerFetch: fusion.innerFetch }).deps,
    });
    expect(absent.mode).toBe('fusion');
    expect(absent.adapters).toEqual([]);

    const explicit = await runWebSearchCore('q', new AbortController().signal, {
      ...defaultDeps({ config: { engineOrder: ['bing'] } }).deps,
    });
    expect(explicit.mode).toBe('sequential');
    expect(explicit.adapters.map((a) => a.id)).toEqual(['bing']);
  });

  it('outcome.hits stay SearchHit-shaped for the material consumer (title/url/snippet)', async () => {
    const { innerFetch } = fusionInnerFetch();
    const { outcome } = await runWebSearchCore('q', new AbortController().signal, {
      ...defaultDeps({ innerFetch }).deps,
    });
    expect(outcome.hits[0]).toMatchObject({
      title: expect.any(String),
      url: expect.stringMatching(/^https?:\/\//),
      snippet: expect.any(String),
      engine: expect.any(String),
    });
  });
});

describe('handler export', () => {
  it('the default export is a wired handler function', async () => {
    expect(typeof webSearchHandler).toBe('function');
  });
});
