/**
 * SearchBoost provider registry (10-11 pools child) — upstream provider
 * PROTOCOLS (vendored search-boost v0.2.4 @ a218d8a5 engines.js / exa-free.js
 * / engine-endpoints.mjs; originals in vendor/search-boost/upstream/) on the
 * Closure bounded transport, plus Closure compat engines (baidu / searxng(-
 * local) / bocha) behind the SAME registry (design: "one registry").
 *
 * Protocol fidelity notes:
 *   - bing / ddg: upstream request shapes (www.bing.com + count; DDG html GET),
 *     parsed with Closure's fixture-proven DOM parsers (parseBingHtml /
 *     parseDdgHtml — not evidenced worse than upstream regex) + upstream's
 *     bing `u=a1…` redirect unwrap (now inside parseBingHtml) and 202/anomaly
 *     anti-bot classification.
 *   - yahoo: upstream regex parse ported verbatim (no Closure precedent).
 *   - exa-free: upstream 3-request MCP handshake (initialize →
 *     notifications/initialized → tools/call web_search_exa) incl. SSE
 *     last-`data:` parsing and notification-202-empty-body handling;
 *     clientInfo identifies as closure-research.
 *   - anysearch: NEVER sends Authorization in the free pool even when a key
 *     exists; keyed mode only for api/hybrid pool runs. HTTP error bodies are
 *     never read/echoed/persisted (upstream security rule — the envelope can
 *     carry server-generated credentials).
 *   - tavily / brave / exa: upstream bodies/headers (api_key in body for
 *     tavily; x-subscription-token for brave; x-api-key for exa;
 *     startPublishedDate recency mapping).
 *   - upstream per-engine 15/20/25s timeouts are superseded by the host
 *     transport's uniform 15 s per-HTTP deadline incl. body (child design).
 *
 * All network goes through the injected `ctx.http` (searchBoostTransport's
 * bounded seam) — zero direct netFetch here.
 */
import type { EngineFailureReason, EngineFetcher } from './searchEngines';
import {
  BING_SEARCH_HOSTS,
  createBaiduHtmlAdapter,
  createBochaAdapter,
  EngineUnavailableError,
  looksLikeBingCaptcha,
  looksLikeBraveWebCaptcha,
  looksLikeSogouCaptcha,
  parseBingHtml,
  parseBraveWebHtml,
  parseDdgHtml,
  parseSogouHtml,
} from './searchEngines';
import { managedSearch, type ManagedSearchResult } from './contentExtractors/managedEngineBridge';
import { collapseSpace, type ProviderHit } from './searchBoostFusion';
import {
  SearchBoostTransportError,
  type SearchBoostHttpInit,
  type SearchBoostHttpOpts,
  type SearchBoostResponse,
} from './searchBoostTransport';

// ── Engine error taxonomy ──

/**
 * Typed provider failure — thrown by providers, classified by the chain
 * executor AND the fusion runner. Extends EngineUnavailableError so the
 * sequential chain's describeEngineFailure keeps its taxonomy (reason field
 * shape is identical).
 */
export class SearchBoostEngineError extends EngineUnavailableError {
  constructor(engineId: string, reason: EngineFailureReason, message: string) {
    super(engineId, reason, message);
    this.name = 'SearchBoostEngineError';
  }
}

/** Engine-facing view of the bounded transport (one per fusion run / sequential chain). */
export type SearchBoostHttpFn = (
  url: string,
  init?: SearchBoostHttpInit,
  opts?: SearchBoostHttpOpts,
) => Promise<SearchBoostResponse>;

export interface SearchBoostEngineCtx {
  http: SearchBoostHttpFn;
}

export interface ProviderQueryOpts {
  includeDomains: string[];
  excludeDomains: string[];
  recency: 'day' | 'week' | 'month' | 'year' | null;
  depth: 'basic' | 'advanced';
  /**
   * AnySearch participates ANONYMOUSLY unless it is running as an explicitly
   * enabled keyed API engine in this run (dispatcher computes: non-free pool
   * tag + stored key + explicit enabledApiEngines opt-in). Upstream's
   * enginePool mechanism gated this via enabledKeyed availability; our gate
   * moves into this flag so a `pool` tool param alone can never send a key.
   */
  anysearchKeyed?: boolean;
}

export interface SearchBoostEngineEntry {
  name: string;
  /**
   * Display/legacy classification (EngineAdapter.kind mapping, anysearch
   * keyed-flag). NOT the pool-membership truth — that is `pools` below (the
   * strictly-keyless invariant is enforced there; anysearch keyed-ready is
   * kind 'api' while remaining a permanent free-pool member).
   */
  kind: 'free' | 'api' | 'compat';
  /**
   * Pool MEMBERSHIP (root acceptance: the automatic/free pool is strictly
   * keyless). `free` members run in auto/free; `api` members run in api/hybrid
   * only. AnySearch is a free member ALWAYS (its anonymous route survives even
   * when keyed+enabled) and additionally an api member when keyed-ready.
   * Frozen shared shapes — membership is never mutated.
   */
  pools: Readonly<{ free: boolean; api: boolean }>;
  /** Hostname(s) this engine talks to — sequential-chain EngineGate keys. */
  hosts: string[];
  /** Tavily filters include-domains server-side; every other engine gets `site:` re-added by the dispatcher. */
  nativeDomains?: boolean;
  search(
    query: string,
    count: number,
    opts: ProviderQueryOpts,
    ctx: SearchBoostEngineCtx,
  ): Promise<ProviderHit[]>;
}

// ── engine-endpoints.mjs port ──

/** upstream engine-endpoints.mjs ENGINE_BASE_URLS (API bases, not full endpoints). */
export const ENGINE_BASE_URLS = Object.freeze({
  tavily: 'https://api.tavily.com',
  brave: 'https://api.search.brave.com/res/v1',
  exa: 'https://api.exa.ai',
  anysearch: 'https://api.anysearch.com/v1',
});

/** upstream engine-endpoints.mjs ENGINE_SEARCH_PATHS. */
export const ENGINE_SEARCH_PATHS = Object.freeze({
  tavily: '/search',
  brave: '/web/search',
  exa: '/search',
  anysearch: '/search',
});

/** upstream engine-endpoints.mjs normalizeEngineBaseUrl — absolute HTTP(S), no credentials/query/fragment. */
export function normalizeEngineBaseUrl(value: string): string {
  const message = 'Base URL must be an absolute HTTP(S) URL without credentials, query or fragment';
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) throw new Error(message);
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(message);
  }
  if (
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[?#\\\s]/.test(value.trim())
  ) {
    throw new Error(message);
  }
  return url.href.replace(/\/+$/, '');
}

/** upstream engine-endpoints.mjs engineSearchUrl — prefix-preserving search-path append. */
export function engineSearchUrl(
  name: keyof typeof ENGINE_SEARCH_PATHS,
  bases: Partial<Record<string, string>> = {},
): string {
  return normalizeEngineBaseUrl(bases[name] ?? ENGINE_BASE_URLS[name]) + ENGINE_SEARCH_PATHS[name];
}

// ── Shared HTML helpers (upstream engines.js) ──

/**
 * upstream engines.js UA_CHROME — the free HTML engines (bing/ddg/yahoo) send
 * a browser UA per the upstream protocol; the research default UA on a SERP
 * scrape is an immediate anti-bot surface. (netFetch lets an explicit header win.)
 */
const UA_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36';

const stripTags = (s: unknown): string => String(s ?? '').replace(/<[^>]*>/g, ' ');

const decodeHtml = (s: unknown): string =>
  String(s ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—');

// ── Bing (www.bing.com primary → cn.bing.com domestic fallback; Closure DOM parser) ──

async function bingSearchHost(
  host: (typeof BING_SEARCH_HOSTS)[number],
  query: string,
  count: number,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const url = `https://${host}/search?q=${encodeURIComponent(query)}&count=${Math.min(count, 20)}`;
  const res = await ctx.http(url, { headers: { 'user-agent': UA_CHROME } }, { engineId: 'bing' });
  if (!res.ok) throw new SearchBoostEngineError('bing', 'http', `bing http ${res.status}`);
  const html = await res.text();
  if (looksLikeBingCaptcha(html)) {
    throw new SearchBoostEngineError('bing', 'anti-bot', `bing: captcha page (challenge)`);
  }
  const hits = parseBingHtml(html, 'bing');
  if (hits.length === 0) {
    throw new SearchBoostEngineError(
      'bing',
      'empty',
      'bing: no b_algo result blocks parsed (structure changed?)',
    );
  }
  return hits.slice(0, count).map((h, i) => ({
    title: h.title,
    url: h.url,
    snippet: h.snippet,
    published: h.published ?? null,
    providerRank: i + 1,
  }));
}

async function bingSearch(
  query: string,
  count: number,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const [primaryHost, fallbackHost] = BING_SEARCH_HOSTS;
  try {
    return await bingSearchHost(primaryHost, query, count, ctx);
  } catch (primaryErr) {
    if (
      primaryErr instanceof SearchBoostTransportError &&
      (primaryErr.failure === 'abort' ||
        primaryErr.failure === 'budget' ||
        primaryErr.failure === 'deadline')
    ) {
      throw primaryErr;
    }
    try {
      return await bingSearchHost(fallbackHost, query, count, ctx);
    } catch (fallbackErr) {
      if (
        primaryErr instanceof SearchBoostEngineError &&
        !(fallbackErr instanceof SearchBoostEngineError)
      ) {
        throw primaryErr;
      }
      throw fallbackErr;
    }
  }
}

// ── Sogou (https://www.sogou.com/web — keyless domestic HTML engine) ──

async function sogouSearch(
  query: string,
  count: number,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const url = `https://www.sogou.com/web?query=${encodeURIComponent(query)}`;
  const res = await ctx.http(url, { headers: { 'user-agent': UA_CHROME } }, { engineId: 'sogou' });
  if (!res.ok) throw new SearchBoostEngineError('sogou', 'http', `sogou http ${res.status}`);
  const html = await res.text();
  if (looksLikeSogouCaptcha(html, res.finalUrl)) {
    throw new SearchBoostEngineError('sogou', 'anti-bot', 'sogou: captcha/antispider challenge');
  }
  const hits = parseSogouHtml(html, 'sogou');
  if (hits.length === 0) {
    throw new SearchBoostEngineError(
      'sogou',
      'empty',
      'sogou: no result blocks parsed (structure changed?)',
    );
  }
  return hits.slice(0, count).map((h, i) => ({
    title: h.title,
    url: h.url,
    snippet: h.snippet,
    published: h.published ?? null,
    providerRank: i + 1,
  }));
}

// ── DuckDuckGo (upstream protocol: html GET; Closure DOM parser) ──

async function ddgSearch(
  query: string,
  count: number,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await ctx.http(url, { headers: { 'user-agent': UA_CHROME } }, { engineId: 'ddg' });
  if (res.status === 202) {
    throw new SearchBoostEngineError('ddg', 'anti-bot', 'ddg: HTTP 202 (bot challenge)');
  }
  if (!res.ok) throw new SearchBoostEngineError('ddg', 'http', `ddg: HTTP ${res.status}`);
  const html = await res.text();
  const hits = parseDdgHtml(html, 'ddg');
  if (hits.length === 0) {
    if (html.toLowerCase().includes('anomaly')) {
      throw new SearchBoostEngineError(
        'ddg',
        'anti-bot',
        'ddg: anomaly/challenge page parsed 0 anchors',
      );
    }
    throw new SearchBoostEngineError(
      'ddg',
      'empty',
      'ddg: no result anchors parsed (structure changed?)',
    );
  }
  return hits.slice(0, count).map((h, i) => ({
    title: h.title,
    url: h.url,
    snippet: h.snippet,
    published: null,
    providerRank: i + 1,
  }));
}

// ── Yahoo (upstream engines.js yahooSearch — regex parse ported verbatim) ──

function decodeYahooUrl(href: string): string {
  const m = /[?&/]RU=([^/&]+)/i.exec(String(href ?? ''));
  if (!m) return href;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return href;
  }
}

async function yahooSearch(
  query: string,
  count: number,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const url = `https://search.yahoo.com/search?p=${encodeURIComponent(query)}`;
  const res = await ctx.http(url, { headers: { 'user-agent': UA_CHROME } }, { engineId: 'yahoo' });
  if (!res.ok) throw new SearchBoostEngineError('yahoo', 'http', `yahoo http ${res.status}`);
  const html = await res.text();
  const hits: ProviderHit[] = [];
  const seen = new Set<string>();
  const push = (href: string, titleHtml: string, snippetHtml = '', providerRank: number): void => {
    if (hits.length >= count) return;
    const u = decodeYahooUrl(String(href).replace(/&amp;/g, '&'));
    if (!/^https?:\/\//i.test(u) || seen.has(u)) return;
    const title = collapseSpace(decodeHtml(stripTags(titleHtml)));
    if (!title) return;
    seen.add(u);
    hits.push({
      title,
      providerRank,
      url: u,
      snippet: snippetHtml ? collapseSpace(decodeHtml(stripTags(snippetHtml))).slice(0, 240) : '',
      published: null,
    });
  };
  // primary: organic algo blocks (modern Yahoo layout)
  const blocks = html.split(/<div class="dd fst algo /).slice(1);
  for (const [index, block] of blocks.entries()) {
    const anchor = /compTitle[\s\S]*?<a[^>]+href="([^"]+)"/i.exec(block);
    const titleM = /<h3[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i.exec(block);
    if (!anchor || !titleM) continue;
    const snippetM = /class="[^"]*compText[^"]*"[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    push(anchor[1], titleM[1], snippetM?.[1] ?? '', index + 1);
  }
  // fallback: any compTitle + title h3 pair the block split missed. Supplemental
  // parse positions follow the primary stream, including slots whose URL/title
  // was invalid — neither filtering nor dedup promotes a hit.
  if (hits.length < count) {
    let fallbackRank = blocks.length;
    for (const m of html.matchAll(
      /<div class="compTitle[^"]*"[\s\S]*?<a[^>]+href="([^"]+)"[\s\S]*?<h3[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/h3>/gi,
    )) {
      push(m[1], m[2], '', (fallbackRank += 1));
      if (hits.length >= count) break;
    }
  }
  if (hits.length === 0) {
    throw new SearchBoostEngineError('yahoo', 'empty', 'yahoo: parsed 0 hits (structure changed)');
  }
  return hits;
}

// ── Brave Web Free HTML Search (open-webSearch parser, keyless) ──

async function braveWebSearch(
  query: string,
  count: number,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const url = `https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`;
  const res = await ctx.http(
    url,
    {
      headers: {
        'user-agent': UA_CHROME,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8',
      },
    },
    { engineId: 'brave-web' },
  );
  if (!res.ok)
    throw new SearchBoostEngineError('brave-web', 'http', `brave-web http ${res.status}`);
  const html = await res.text();
  if (looksLikeBraveWebCaptcha(html)) {
    throw new SearchBoostEngineError('brave-web', 'anti-bot', 'brave-web: captcha/challenge page');
  }
  const hits = parseBraveWebHtml(html, 'brave-web');
  if (hits.length === 0) {
    throw new SearchBoostEngineError(
      'brave-web',
      'empty',
      'brave-web: no result blocks parsed (structure changed?)',
    );
  }
  return hits.slice(0, count).map((h, i) => ({
    title: h.title,
    url: h.url,
    snippet: h.snippet,
    published: h.published ?? null,
    providerRank: i + 1,
  }));
}

// ── Built-in Managed SearXNG Sidecar (`searxng-builtin`) ──

async function searxngBuiltinSearch(
  query: string,
  count: number,
  searchFn: (params: { query: string; maxResults?: number }) => Promise<ManagedSearchResult>,
): Promise<ProviderHit[]> {
  const res = await searchFn({ query, maxResults: Math.min(20, Math.max(1, count)) });
  if (!res.ok) {
    throw new SearchBoostEngineError(
      'searxng-builtin',
      'network',
      res.error || 'searxng-builtin unavailable',
    );
  }
  const hits = (res.hits ?? [])
    .filter((h) => h && typeof h.url === 'string' && /^https?:\/\//i.test(h.url))
    .slice(0, count)
    .map((h, i) => ({
      title: collapseSpace(h.title || h.url),
      url: h.url,
      snippet: collapseSpace(h.snippet ?? ''),
      published: null,
      providerRank: i + 1,
    }));
  if (hits.length === 0) {
    throw new SearchBoostEngineError('searxng-builtin', 'empty', 'searxng-builtin: 0 hits');
  }
  return hits;
}

// ── Exa-free (upstream exa-free.js — keyless hosted MCP, session-reused) ──

const EXA_MCP_URL = 'https://mcp.exa.ai/mcp';
const EXA_MCP_PROTOCOL = '2025-03-26';
const EXA_SESSION_TTL_MS = 10 * 60_000;

interface McpPostResult {
  json: Record<string, unknown>;
  sessionId: string | undefined;
}

let exaMcpNextId = 1;
let cachedExaSession: { id: string; expiresAt: number } | null = null;

/** Test seam: clear the cached Exa MCP session so unit tests observe fresh handshakes. */
export function resetExaFreeSessionForTests(): void {
  cachedExaSession = null;
}

/** upstream exa-free.js exaMcpPost — JSON-RPC over the bounded transport; SSE-aware; notification-202 aware. */
async function exaMcpPost(
  ctx: SearchBoostEngineCtx,
  body: { jsonrpc: string; id?: number; method: string; params: unknown },
  sessionId: string | undefined,
): Promise<McpPostResult> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await ctx.http(
    EXA_MCP_URL,
    { method: 'POST', headers, body: JSON.stringify(body) },
    { engineId: 'exa-free' },
  );
  if (!res.ok) {
    if (res.status === 429) {
      throw new SearchBoostEngineError(
        'exa-free',
        'http',
        'exa-free: rate-limited (429) — anonymous MCP quota exhausted; retry later',
      );
    }
    throw new SearchBoostEngineError('exa-free', 'http', `exa-free: MCP http ${res.status}`);
  }
  const newSession = res.header('mcp-session-id') ?? sessionId;
  const ctype = res.header('content-type') ?? '';
  const raw = await res.text();
  // Notifications (no `id`) are answered with 202 + empty body — nothing to parse.
  const isNotification = body.id === undefined;
  if (!raw.trim()) {
    if (isNotification) return { json: {}, sessionId: newSession };
    throw new SearchBoostEngineError('exa-free', 'empty', 'exa-free: empty response body');
  }
  let payload: string | null;
  // SSE transport: the last `data:` line carries the JSON-RPC message.
  if (ctype.includes('text/event-stream') || raw.includes('\ndata: ')) {
    const dataLines = raw
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => l.slice(6));
    payload = dataLines[dataLines.length - 1] ?? null;
  } else {
    payload = raw;
  }
  if (!payload) {
    if (isNotification) return { json: {}, sessionId: newSession };
    throw new SearchBoostEngineError('exa-free', 'empty', 'exa-free: empty SSE response');
  }
  let parsed: { error?: { code?: number; message?: string } } | undefined;
  try {
    parsed = JSON.parse(payload) as { error?: { code?: number; message?: string } };
  } catch {
    if (isNotification) return { json: {}, sessionId: newSession };
    throw new SearchBoostEngineError('exa-free', 'empty', 'exa-free: response body not JSON');
  }
  if (parsed?.error) {
    throw new SearchBoostEngineError(
      'exa-free',
      'http',
      `exa-free: MCP error ${parsed.error.code ?? '?'} ${parsed.error.message ?? ''}`.slice(0, 80),
    );
  }
  return { json: parsed as Record<string, unknown>, sessionId: newSession };
}

/** upstream exa-free.js parseExaFreeText — markdown blocks (Title:/URL:/Highlights:) with markdown-link fallback. */
export function parseExaFreeText(text: string): ProviderHit[] {
  const hits: ProviderHit[] = [];
  for (const block of String(text).split(/\n---+\n/)) {
    const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
    const url = block.match(/^URL:\s*(https?:\/\/\S+)$/m)?.[1]?.trim();
    if (!title || !url) continue;
    const hi = block.search(/^Highlights:\s*/m);
    const snippet =
      hi >= 0
        ? block
            .slice(hi)
            .replace(/^Highlights:\s*/m, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 240)
        : '';
    hits.push({ title, url, snippet, published: null });
  }
  if (hits.length > 0) return hits;
  // fallback: markdown links [Title](URL)
  for (const m of String(text).matchAll(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g)) {
    hits.push({ title: m[1].trim().slice(0, 120), url: m[2].trim(), snippet: '', published: null });
  }
  return hits;
}

/**
 * upstream exa-free.js searchExaFree — reuses the MCP session across calls
 * (10-min TTL) to save 2/3 of HTTP budget; automatically re-initializes once
 * if the cached session expires or is rejected by the server.
 */
async function initExaFreeSession(ctx: SearchBoostEngineCtx): Promise<string> {
  const init = await exaMcpPost(
    ctx,
    {
      jsonrpc: '2.0',
      id: exaMcpNextId++,
      method: 'initialize',
      params: {
        protocolVersion: EXA_MCP_PROTOCOL,
        capabilities: {},
        clientInfo: { name: 'closure-research', version: '1.0' },
      },
    },
    undefined,
  );
  if (!init.sessionId) {
    throw new SearchBoostEngineError(
      'exa-free',
      'empty',
      'exa-free: no MCP session id (initialize failed)',
    );
  }
  // initialized notification (fire-and-forget; non-fatal)
  try {
    await exaMcpPost(
      ctx,
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      init.sessionId,
    );
  } catch {
    /* notification failure is not fatal */
  }
  cachedExaSession = { id: init.sessionId, expiresAt: Date.now() + EXA_SESSION_TTL_MS };
  return init.sessionId;
}

async function exaFreeSearch(
  query: string,
  count: number,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const reuse =
    cachedExaSession && cachedExaSession.expiresAt > Date.now() ? cachedExaSession.id : null;
  let sessionId = reuse ?? (await initExaFreeSession(ctx));

  let call: McpPostResult;
  try {
    call = await exaMcpPost(
      ctx,
      {
        jsonrpc: '2.0',
        id: exaMcpNextId++,
        method: 'tools/call',
        params: { name: 'web_search_exa', arguments: { query, numResults: Math.min(count, 10) } },
      },
      sessionId,
    );
  } catch (err) {
    if (
      reuse &&
      err instanceof SearchBoostEngineError &&
      err.reason === 'http' &&
      !err.message.includes('429')
    ) {
      cachedExaSession = null;
      sessionId = await initExaFreeSession(ctx);
      call = await exaMcpPost(
        ctx,
        {
          jsonrpc: '2.0',
          id: exaMcpNextId++,
          method: 'tools/call',
          params: { name: 'web_search_exa', arguments: { query, numResults: Math.min(count, 10) } },
        },
        sessionId,
      );
    } else {
      throw err;
    }
  }

  if (call.sessionId) {
    cachedExaSession = { id: call.sessionId, expiresAt: Date.now() + EXA_SESSION_TTL_MS };
  }
  const content =
    (call.json as { result?: { content?: Array<{ type?: string; text?: string }> } }).result
      ?.content ?? [];
  const text = content
    .filter((c) => c?.type === 'text')
    .map((c) => c.text ?? '')
    .join('\n');
  if (!text.trim()) return [];
  return parseExaFreeText(text).slice(0, count);
}

// ── Tavily (upstream engines.js tavilySearch — api_key in body) ──

async function tavilySearch(
  query: string,
  count: number,
  opts: ProviderQueryOpts,
  key: string,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const body: Record<string, unknown> = {
    api_key: key,
    query,
    search_depth: opts.depth ?? 'basic',
    max_results: count,
    include_answer: false,
    include_raw_content: false,
  };
  if (opts.includeDomains?.length) body.include_domains = opts.includeDomains.slice(0, 5);
  if (opts.excludeDomains?.length) body.exclude_domains = opts.excludeDomains.slice(0, 5);
  if (opts.recency) body.time_range = opts.recency;
  // carriesSecretBody: the JSON body embeds api_key — the transport applies
  // its credential cross-origin redirect refusal to body-carried secrets too.
  const res = await ctx.http(
    engineSearchUrl('tavily'),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      carriesSecretBody: true,
    },
    { engineId: 'tavily' },
  );
  if (!res.ok) throw new SearchBoostEngineError('tavily', 'http', `tavily http ${res.status}`);
  interface TavilyRow {
    title?: string;
    url?: string;
    content?: string;
    published_date?: string;
    publishedDate?: string;
  }
  let json: { results?: TavilyRow[] };
  try {
    json = JSON.parse(await res.text()) as typeof json;
  } catch {
    throw new SearchBoostEngineError('tavily', 'empty', 'tavily: invalid JSON response');
  }
  return (json.results ?? [])
    .filter((r): r is TavilyRow & { url: string } => !!r && typeof r.url === 'string')
    .slice(0, count)
    .map((r, index) => ({
      providerRank: index + 1,
      title: collapseSpace(r.title ?? ''),
      url: r.url,
      snippet: collapseSpace(r.content ?? '').slice(0, 240),
      content: r.content,
      published: r.published_date || r.publishedDate || null,
    }));
}

// ── Brave (upstream engines.js braveSearch) ──

async function braveSearch(
  query: string,
  count: number,
  opts: ProviderQueryOpts,
  key: string,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  let url = `${engineSearchUrl('brave')}?q=${encodeURIComponent(query)}&count=${Math.min(count, 20)}`;
  const freshnessMap = { day: 'pd', week: 'pw', month: 'pm', year: 'py' } as const;
  const freshness = opts.recency ? freshnessMap[opts.recency] : undefined;
  if (freshness) url += `&freshness=${freshness}`;
  const res = await ctx.http(
    url,
    { headers: { 'x-subscription-token': key, accept: 'application/json' } },
    { engineId: 'brave' },
  );
  if (!res.ok) throw new SearchBoostEngineError('brave', 'http', `brave http ${res.status}`);
  interface BraveRow {
    title?: string;
    url?: string;
    description?: string;
    age?: string;
  }
  let json: { web?: { results?: BraveRow[] } };
  try {
    json = JSON.parse(await res.text()) as typeof json;
  } catch {
    throw new SearchBoostEngineError('brave', 'empty', 'brave: invalid JSON response');
  }
  return (json.web?.results ?? [])
    .filter((r): r is BraveRow & { url: string } => !!r && typeof r.url === 'string')
    .slice(0, count)
    .map((r, index) => ({
      providerRank: index + 1,
      title: collapseSpace(r.title ?? ''),
      url: r.url,
      snippet: collapseSpace(r.description ?? ''),
      published: r.age || null,
    }));
}

// ── Exa keyed (upstream engines.js exaSearch) ──

async function exaSearch(
  query: string,
  count: number,
  opts: ProviderQueryOpts,
  key: string,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const body: Record<string, unknown> = { query, numResults: count, contents: { text: true } };
  if (opts.recency) {
    const days = ({ day: 1, week: 7, month: 30, year: 365 } as const)[opts.recency];
    // Exa's documented filter is startPublishedDate (ISO 8601).
    body.startPublishedDate = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  }
  const res = await ctx.http(
    engineSearchUrl('exa'),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(body),
    },
    { engineId: 'exa' },
  );
  if (!res.ok) throw new SearchBoostEngineError('exa', 'http', `exa http ${res.status}`);
  interface ExaRow {
    title?: string;
    url?: string;
    text?: string;
    publishedDate?: string;
  }
  let json: { results?: ExaRow[] };
  try {
    json = JSON.parse(await res.text()) as typeof json;
  } catch {
    throw new SearchBoostEngineError('exa', 'empty', 'exa: invalid JSON response');
  }
  return (json.results ?? [])
    .filter((r): r is ExaRow & { url: string } => !!r && typeof r.url === 'string')
    .slice(0, count)
    .map((r, index) => ({
      providerRank: index + 1,
      title: collapseSpace(r.title ?? ''),
      url: r.url,
      snippet: collapseSpace(r.text ?? '').slice(0, 240),
      content: r.text,
      published: r.publishedDate || null,
    }));
}

// ── AnySearch (upstream engines.js anysearchSearch — free pool NEVER sends the key) ──

async function anysearchSearch(
  query: string,
  count: number,
  opts: ProviderQueryOpts,
  key: string | undefined,
  ctx: SearchBoostEngineCtx,
): Promise<ProviderHit[]> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.anysearchKeyed && key) headers.authorization = `Bearer ${key}`;
  const res = await ctx.http(
    engineSearchUrl('anysearch'),
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        query,
        max_results: Math.min(10, Math.max(1, count)),
        format: 'json',
      }),
    },
    { engineId: 'anysearch' },
  );
  if (!res.ok) {
    // AnySearch's error envelope can contain auto-generated credentials. Never
    // read HTTP error bodies, or echo/persist/retry error envelopes (upstream).
    throw new SearchBoostEngineError('anysearch', 'http', `anysearch http ${res.status}`);
  }
  let json: {
    code?: number;
    data?: {
      results?: Array<{ title?: string; url?: string; snippet?: string; content?: string }>;
    };
  };
  try {
    json = JSON.parse(await res.text()) as typeof json;
  } catch {
    throw new SearchBoostEngineError('anysearch', 'empty', 'anysearch: invalid JSON response');
  }
  if (json?.code !== 0 || !Array.isArray(json?.data?.results)) {
    throw new SearchBoostEngineError(
      'anysearch',
      'empty',
      'anysearch: invalid or unsuccessful response',
    );
  }
  return (json.data?.results ?? [])
    .filter((r) => r && typeof r.url === 'string')
    .slice(0, count)
    .map((r, index) => ({
      providerRank: index + 1,
      title: collapseSpace(r.title ?? ''),
      url: r.url as string,
      snippet: collapseSpace(r.snippet ?? r.content ?? '').slice(0, 240),
      ...(typeof r.content === 'string' ? { content: r.content } : {}),
      published: null,
    }));
}

// ── Compat engines through the same registry ──

/**
 * EngineFetcher view over the bounded transport — lets the existing Closure
 * adapters (baidu bootstrap cookie / searxng / bocha) run under the fusion
 * bounds without touching their fixture-proven internals. Their per-call
 * `timeoutMs` is superseded by the transport's uniform 15 s deadline.
 */
export function engineFetcherFromHttp(http: SearchBoostHttpFn, engineId: string): EngineFetcher {
  return async (url, init = {}, _opts = {}) => {
    const res = await http(url, init, { engineId });
    return {
      status: res.status,
      ok: res.ok,
      text: await res.text(),
      finalUrl: res.finalUrl,
      setCookie: res.setCookie(),
      getHeader: res.header,
    };
  };
}

/**
 * Inverse adapter: an EngineFetcher (sequential-chain seam, fixture-injectable)
 * viewed as the transport fn the providers consume. Header access degrades to
 * the fetcher's optional `getHeader`.
 */
export function httpFromEngineFetcher(
  fetcher: EngineFetcher,
  signal?: AbortSignal,
): SearchBoostHttpFn {
  return async (url, init = {}) => {
    const res = await fetcher(url, init, { signal });
    const buffered = res.text;
    return {
      status: res.status,
      ok: res.ok,
      finalUrl: res.finalUrl ?? url,
      header: (name) => res.getHeader?.(name) ?? null,
      setCookie: () => res.setCookie ?? [],
      text: async () => buffered,
    };
  };
}

// ── Registry construction ──

export interface SearchBoostEngineSpec {
  keys: {
    tavily?: string;
    bocha?: string;
    anysearch?: string;
    brave?: string;
    exa?: string;
  };
  /** Explicitly opted-in keyed API engines (members of SEARCH_API_ENGINE_IDS: tavily/brave/exa/anysearch/bocha). */
  enabledApiEngines: ReadonlySet<string>;
  /** True when the built-in managed research engine sidecar (`searxng-builtin`) is ready. */
  searxngBuiltinAvailable?: boolean;
  /** Optional injectable managed search seam for tests. */
  managedSearchFn?: (params: {
    query: string;
    maxResults?: number;
  }) => Promise<ManagedSearchResult>;
  /**
   * Override fetcher for COMPAT engines only (sequential-chain test seam —
   * fixture fetchers inject baidu/bocha responses without network).
   * Free/api providers always run over the ctx.http transport.
   */
  compatFetcher?: EngineFetcher;
}

/**
 * Build the ONE engine registry. Entries only exist when their gate passes:
 * `searxng-builtin` (when sidecar ready), free engines always (`bing`, `ddg`,
 * `brave-web`, `yahoo`, `exa-free`, `anysearch`, `sogou`), `baidu` always
 * (compat), and keyed API engines (`bocha`, `tavily`, `brave`, `exa`) ONLY
 * with a stored key AND explicit opt-in.
 */
export function buildSearchBoostEngineRegistry(
  spec: SearchBoostEngineSpec,
): Record<string, SearchBoostEngineEntry> {
  const anysearchKeyedReady = !!spec.keys.anysearch && spec.enabledApiEngines.has('anysearch');
  const FREE_ONLY = Object.freeze({ free: true, api: false });
  const registry: Record<string, SearchBoostEngineEntry> = {};

  if (spec.searxngBuiltinAvailable) {
    const searchFn = spec.managedSearchFn ?? managedSearch;
    registry['searxng-builtin'] = {
      name: 'searxng-builtin',
      kind: 'free',
      pools: FREE_ONLY,
      hosts: ['127.0.0.1'],
      search: (q, n) => searxngBuiltinSearch(q, n, searchFn),
    };
  }

  const baseEntries: Record<string, SearchBoostEngineEntry> = {
    bing: {
      name: 'bing',
      kind: 'free',
      pools: FREE_ONLY,
      hosts: ['www.bing.com'],
      search: (q, n, _o, ctx) => bingSearch(q, n, ctx),
    },
    'brave-web': {
      name: 'brave-web',
      kind: 'free',
      pools: FREE_ONLY,
      hosts: ['search.brave.com'],
      search: (q, n, _o, ctx) => braveWebSearch(q, n, ctx),
    },
    ddg: {
      name: 'ddg',
      kind: 'free',
      pools: FREE_ONLY,
      hosts: ['html.duckduckgo.com'],
      search: (q, n, _o, ctx) => ddgSearch(q, n, ctx),
    },
    yahoo: {
      name: 'yahoo',
      kind: 'free',
      pools: FREE_ONLY,
      hosts: ['search.yahoo.com'],
      search: (q, n, _o, ctx) => yahooSearch(q, n, ctx),
    },
    'exa-free': {
      name: 'exa-free',
      kind: 'free',
      pools: FREE_ONLY,
      hosts: ['mcp.exa.ai'],
      search: (q, n, _o, ctx) => exaFreeSearch(q, n, ctx),
    },
    anysearch: {
      name: 'anysearch',
      kind: anysearchKeyedReady ? 'api' : 'free',
      pools: Object.freeze({ free: true, api: anysearchKeyedReady }),
      hosts: [hostOfBaseUrl(ENGINE_BASE_URLS.anysearch)],
      search: (q, n, o, ctx) => anysearchSearch(q, n, o, spec.keys.anysearch, ctx),
    },
    baidu: {
      name: 'baidu',
      kind: 'compat',
      pools: FREE_ONLY,
      hosts: ['www.baidu.com'],
      search: (q, n, _o, ctx) =>
        compatAdapterSearch(
          createBaiduHtmlAdapter(spec.compatFetcher ?? engineFetcherFromHttp(ctx.http, 'baidu')),
          'baidu',
          q,
          n,
        ),
    },
    sogou: {
      name: 'sogou',
      kind: 'free',
      pools: FREE_ONLY,
      hosts: ['www.sogou.com'],
      search: (q, n, _o, ctx) => sogouSearch(q, n, ctx),
    },
  };
  Object.assign(registry, baseEntries);
  const API_ONLY = Object.freeze({ free: false, api: true });
  // Bocha carries the same explicit paid opt-in gate as the upstream keyed
  // APIs (root acceptance): its entry exists only with key AND enable (the
  // explicit engineOrder force-enable path satisfies "deliberate manual
  // selection"). A stored key alone NEVER joins the automatic/free pool.
  if (spec.keys.bocha && spec.enabledApiEngines.has('bocha')) {
    registry.bocha = {
      name: 'bocha',
      kind: 'api',
      pools: API_ONLY,
      hosts: ['api.bochaai.com'],
      search: (q, n, _o, ctx) =>
        compatAdapterSearch(
          createBochaAdapter(
            spec.keys.bocha!,
            spec.compatFetcher ?? engineFetcherFromHttp(ctx.http, 'bocha'),
          ),
          'bocha',
          q,
          n,
        ),
    };
  }
  if (spec.keys.tavily && spec.enabledApiEngines.has('tavily')) {
    registry.tavily = {
      name: 'tavily',
      kind: 'api',
      pools: API_ONLY,
      hosts: [hostOfBaseUrl(ENGINE_BASE_URLS.tavily)],
      nativeDomains: true,
      search: (q, n, o, ctx) => tavilySearch(q, n, o, spec.keys.tavily!, ctx),
    };
  }
  if (spec.keys.brave && spec.enabledApiEngines.has('brave')) {
    registry.brave = {
      name: 'brave',
      kind: 'api',
      pools: API_ONLY,
      hosts: [hostOfBaseUrl(ENGINE_BASE_URLS.brave)],
      search: (q, n, o, ctx) => braveSearch(q, n, o, spec.keys.brave!, ctx),
    };
  }
  if (spec.keys.exa && spec.enabledApiEngines.has('exa')) {
    registry.exa = {
      name: 'exa',
      kind: 'api',
      pools: API_ONLY,
      hosts: [hostOfBaseUrl(ENGINE_BASE_URLS.exa)],
      search: (q, n, o, ctx) => exaSearch(q, n, o, spec.keys.exa!, ctx),
    };
  }
  return registry;
}

function hostOfBaseUrl(base: string): string {
  try {
    return new URL(base).hostname;
  } catch {
    return base;
  }
}

/** Adapt a Closure sequential-chain adapter (query,signal)→SearchHit[] to the registry (query,count,opts)→ProviderHit[] shape. */
async function compatAdapterSearch(
  adapter: {
    search(
      query: string,
      signal: AbortSignal,
    ): Promise<Array<{ title: string; url: string; snippet: string }>>;
  },
  engineId: string,
  query: string,
  count: number,
): Promise<ProviderHit[]> {
  // Compat adapters never see the run signal directly — the transport rejects
  // pre/post-dispatch on abort, and an aborted stream surfaces as their thrown
  // transport error. A bare never-aborting signal keeps their contract honest.
  const hits = await adapter.search(query, neverAbort);
  if (hits.length === 0) throw new SearchBoostEngineError(engineId, 'empty', `${engineId}: 0 hits`);
  return hits.slice(0, count).map((h, i) => ({
    title: h.title,
    url: h.url,
    snippet: h.snippet,
    published: null,
    providerRank: i + 1,
  }));
}

const neverAbort = new AbortController().signal;
