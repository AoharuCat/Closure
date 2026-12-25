/**
 * Wiki research tool handlers (`wiki_search` / `wiki_read`) over MediaWiki REST/API.
 * Never throws; degrades network/parse failures via mirror fallbacks and friendly summaries.
 */
import { getLogger } from '@closure/shell-core/logger';
import { emitRuntimeIncident } from '@closure/shell-core/observability/incidentSink';
import { netFetch } from '@closure/media-research/research/netFetch';
import { assertPublicHttpUrl, EngineGate, urlOrigin } from '@closure/shell-core/research/netGuard';
import {
  buildWikiArticleUrl,
  DYNAMIC_WIKI_FARM_DOMAINS,
  extractDynamicWikiSitesFromUrls,
  loadWikiSites,
  makeBwikiSubSite,
  parseBwikiExplicitSiteId,
  parseMediaWikiUrlToSite,
  resolveBwikiSubSitesForText,
  resolveConfiguredWikiSites,
  resolveWikiSiteLanguage,
  type WikiSite,
} from '@closure/media-research/research/wikiSites';
import { splitBilingualQueryVariants } from '@closure/media-research/research/searchBoostFusion';
import { focusFilter } from '@closure/media-research/research/searchBoostPageService';
import {
  buildWikiCacheKey,
  getResearchCacheEntry,
  upsertResearchCacheEntry,
} from '../../research/researchCachePool';
import {
  isManagedEngineReady,
  managedSearch,
} from '@closure/media-research/research/contentExtractors/managedEngineBridge';
import { readSearchConfig } from '@closure/media-research/research/searchConfig';
import { runWebSearchCore } from './searchHandlers';
import type { ToolHandler, ToolExecuteResponse } from './types';

// ── Constants ──

export const WIKITEXT_CAP = 64_000;
const SEARCH_LIMIT_MIN = 1;
const SEARCH_LIMIT_MAX = 50;
/** 站内搜索默认 limit（E10.4 materials:search-online wiki 车道同源引用）。 */
export const DEFAULT_SEARCH_LIMIT = 10;
const DEFAULT_READ_SITE_ID = 'moegirl-cn';
/**
 * wiki_read degradation budget: primary + fallback sites share ONE 120s clock
 * so multi-site degradation completes reliably without conservative aborts.
 */
export const WIKI_READ_TOTAL_BUDGET_MS = 120_000;

/**
 * Moegirl-family site-wide license (P24, CR 2026-08-15): the mirror
 * `api.php?action=parse` response carries NO license field (unlike rest.php),
 * and the mirror serves moegirl content whose site-wide license is
 * CC BY-NC-SA 3.0 — hard-coded here for the mirror-parse path so provenance
 * stays complete. A non-moegirl custom site with `fulltextOnMirror` would be
 * mislabeled by this constant; such sites should expose rest.php (license
 * passthrough) instead.
 */
export const MOEGIRL_MIRROR_LICENSE: WikiLicense = {
  title: 'CC BY-NC-SA 3.0',
  url: 'https://creativecommons.org/licenses/by-nc-sa/3.0/',
};

/** Module-level per-host throttle shared by both default handlers (D9). */
const defaultWikiGate = new EngineGate();

// ── Types ──

export interface WikiSearchHit {
  title: string;
  url: string;
  snippet: string;
  /** Site registry id the hit came from (provenance for the LLM). */
  site: string;
}

export interface WikiLicense {
  title: string;
  url: string;
}

/** One fetch outcome — failures carry a friendly reason, never a throw. */
export interface WikiJsonResult {
  ok: boolean;
  status: number;
  /** Parsed JSON body when the response was 2xx JSON. */
  json?: unknown;
  /** Friendly failure reason when `ok` is false (or an api.php error object). */
  error?: string;
}

export type WikiJsonFetcher = (url: string, signal: AbortSignal) => Promise<WikiJsonResult>;

export interface WikiHandlerDeps {
  /**
   * Site registry seam (tests inject a fixed list). Default resolves PER CALL:
   * presets + the user's custom-site overrides from the search-config sidecar
   * (WP10 settings page), so a settings edit takes effect on the next tool
   * invocation without an app restart.
   */
  sites?: readonly WikiSite[];
  /** Per-host throttle gate (tests pass a zero-interval gate). */
  gate?: EngineGate;
  /** JSON fetcher seam (tests inject fixture-backed stubs; default netFetch-backed). */
  fetchJson?: WikiJsonFetcher;
  /**
   * SSRF guard seam (P10, CR 2026-08-15): every wiki outbound URL is guarded
   * before fetch — user-configured site origins ride the allowlist (trust =
   * JOIN the allowlist, never bypass the guard). Tests inject a pass-through.
   */
  guard?: (url: string, allowlist: readonly string[]) => Promise<void>;
  /** Injectable clock for the wiki_read total-budget matrix (P17). */
  now?: () => number;
  /** Optional dynamic wiki-farm discovery seam (Miraheze/Fandom/Paradox/Huiji/wiki.gg). */
  discoverDynamicSites?: (query: string, signal: AbortSignal) => Promise<WikiSite[]>;
}

/** Default site resolution: enabled presets + user overrides (per call, see WikiHandlerDeps.sites). */
function resolveActiveSites(): readonly WikiSite[] {
  return resolveConfiguredWikiSites(readSearchConfig());
}

/**
 * Origin-level allowlist for wiki outbound (P10): each ACTIVE site's
 * apiBaseUrl origin. Preset hosts are public domains and pass the guard on
 * their own; a custom site pointed at an internal MediaWiki (private host)
 * is trusted exactly at its configured origin — never a guard bypass.
 */
export function wikiOutboundAllowlist(sites: readonly WikiSite[]): string[] {
  const origins: string[] = [];
  for (const site of sites) {
    try {
      origins.push(urlOrigin(new URL(site.apiBaseUrl)));
    } catch {
      // Malformed base URL — the schema (.url(), P10) rejects it at the
      // boundary; a stale hand-edited sidecar entry just gets no entry.
    }
  }
  return origins;
}

// ── URL builders (exported for tests) ──

export function opensearchUrl(site: WikiSite, query: string, limit: number): string {
  return `${site.apiBaseUrl}/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=${limit}&format=json`;
}

export function fulltextSearchUrl(site: WikiSite, query: string, limit: number): string {
  return `${site.apiBaseUrl}/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${limit}&format=json`;
}

export function parsePageUrl(site: WikiSite, title: string): string {
  return `${site.apiBaseUrl}/api.php?action=parse&page=${encodeURIComponent(title)}&prop=wikitext&format=json`;
}

export function restPageUrl(site: WikiSite, title: string): string {
  return `${site.apiBaseUrl}/rest.php/v1/page/${encodeURIComponent(title)}`;
}

/**
 * Human-facing article URL for hits that arrive WITHOUT one (list=search gives
 * no urls). Handles `/w` API roots (Wikipedia, Wikidata, Miraheze) by mapping
 * to `/wiki/<title>`, `/wiki/` farms (Fandom, Huiji, wiki.gg), PRTS `/w/<title>`,
 * and root-path wikis (Moegirl, BWIKI, Paradox).
 */
export function articleUrl(site: WikiSite, title: string): string {
  return buildWikiArticleUrl(site, title);
}

// ── Response parsing (exported for tests; shapes = 2026-08-15 本机实探 fixtures) ──

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * opensearch response: `[term, titles[], descs[], urls[]]`. descs/urls may be
 * absent on some MediaWiki (older servers return `[term, titles]` only) —
 * tolerated: missing urls fall back to constructed article URLs, missing
 * descs to an empty snippet.
 */
export function parseOpenSearchResponse(json: unknown, site: WikiSite): WikiSearchHit[] {
  if (!Array.isArray(json) || json.length < 2) return [];
  const titles = asStringArray(json[1]);
  const descs = json.length > 2 ? asStringArray(json[2]) : [];
  const urls = json.length > 3 ? asStringArray(json[3]) : [];
  return titles.map((title, i) => ({
    title,
    url: urls[i] || articleUrl(site, title),
    snippet: cleanSnippet(descs[i] ?? ''),
    site: site.id,
  }));
}

/**
 * list=search response: `{ query: { search: [{ title, snippet, ... }] } }`.
 * snippet carries `<span class="searchmatch">` HTML — stripped for the LLM.
 */
export function parseFulltextSearchResponse(json: unknown, site: WikiSite): WikiSearchHit[] {
  if (typeof json !== 'object' || json === null) return [];
  const query = (json as Record<string, unknown>).query;
  if (typeof query !== 'object' || query === null) return [];
  const search = (query as Record<string, unknown>).search;
  if (!Array.isArray(search)) return [];
  const hits: WikiSearchHit[] = [];
  for (const entry of search) {
    if (typeof entry !== 'object' || entry === null) continue;
    const title = (entry as Record<string, unknown>).title;
    if (typeof title !== 'string' || !title) continue;
    const snippet = (entry as Record<string, unknown>).snippet;
    hits.push({
      title,
      url: articleUrl(site, title),
      snippet: cleanSnippet(typeof snippet === 'string' ? snippet : ''),
      site: site.id,
    });
  }
  return hits;
}

/** rest.php/v1/page response: `{ title, source (wikitext), license: {url,title}, ... }`. */
export function parseRestPage(
  json: unknown,
): { title: string; wikitext: string; license?: WikiLicense } | null {
  if (typeof json !== 'object' || json === null) return null;
  const obj = json as Record<string, unknown>;
  const source = typeof obj.source === 'string' ? obj.source : '';
  if (!source) return null;
  let license: WikiLicense | undefined;
  if (typeof obj.license === 'object' && obj.license !== null) {
    const raw = obj.license as Record<string, unknown>;
    const title = typeof raw.title === 'string' ? raw.title : '';
    const url = typeof raw.url === 'string' ? raw.url : '';
    if (title || url) license = { title, url };
  }
  return { title: typeof obj.title === 'string' ? obj.title : '', wikitext: source, license };
}

/** api.php parse response: `{ parse: { title, wikitext: { '*': wikitext }, ... } }`. */
export function extractParseWikitext(json: unknown): { title: string; wikitext: string } | null {
  if (typeof json !== 'object' || json === null) return null;
  const parse = (json as Record<string, unknown>).parse;
  if (typeof parse !== 'object' || parse === null) return null;
  const rec = parse as Record<string, unknown>;
  const wikitext =
    typeof rec.wikitext === 'object' && rec.wikitext !== null
      ? (rec.wikitext as Record<string, unknown>)['*']
      : undefined;
  if (typeof wikitext !== 'string' || !wikitext) return null;
  return { title: typeof rec.title === 'string' ? rec.title : '', wikitext };
}

/** api.php error object (`{ error: { code, info } }`) → friendly reason, if present. */
export function extractApiError(json: unknown): string | undefined {
  if (typeof json !== 'object' || json === null) return undefined;
  const err = (json as Record<string, unknown>).error;
  if (typeof err !== 'object' || err === null) return undefined;
  const rec = err as Record<string, unknown>;
  const code = typeof rec.code === 'string' ? rec.code : undefined;
  const info = typeof rec.info === 'string' ? rec.info : undefined;
  if (!code && !info) return undefined;
  return info ? `${code ?? 'api-error'}：${info}` : (code ?? 'api-error');
}

// ── Cleaning / capping (exported for tests) ──

/** Strip searchmatch HTML tags + basic entities (incl. MediaWiki's &nbsp;) + collapse whitespace. */
export function cleanSnippet(raw: string): string {
  // &amp; decodes LAST so double-encoded entities don't over-decode.
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Light wikitext cleaning (D8): remove `<ref>…</ref>` (incl. self-closing) +
 * HTML comments + hidden `display:none` div blocks; collapse consecutive
 * whitespace; trim both sides. TEMPLATES (`{{…}}`) are deliberately KEPT —
 * they are LLM-readable and parsing them is out of scope (template tolerance).
 *
 * Known limit (accepted): the hidden-div regex is non-greedy, so a display:none
 * div NESTING another div stops at the inner `</div>` — nested hidden divs are
 * rare in article wikitext; residual markup is harmless noise for the LLM.
 */
export function cleanWikitext(wikitext: string): string {
  let text = wikitext;
  text = text.replace(/<!--[\s\S]*?-->/g, ''); // HTML comments (multiline)
  text = text.replace(/<ref[\s\S]*?<\/ref>/gi, ''); // <ref>…</ref> (multiline)
  text = text.replace(/<ref\b[^>]*\/>/gi, ''); // self-closing <ref name=x />
  text = text.replace(/<div\b[^>]*display\s*:\s*none[^>]*>[\s\S]*?<\/div>/gi, ''); // hidden divs
  text = text.replace(/[^\S\n]+/g, ' '); // collapse horizontal whitespace runs (keep newlines)
  text = text.replace(/ ?\n/g, '\n'); // strip trailing spaces before newlines
  text = text.replace(/\n /g, '\n'); // strip line-leading indentation (single space post-collapse)
  text = text.replace(/\n{3,}/g, '\n\n'); // collapse blank-line runs to one blank line
  return text.trim();
}

/** Cap cleaned wikitext, appending the scope-mandated truncation tail note. */
export function capWikitext(
  text: string,
  fullUrl: string,
  cap: number = WIKITEXT_CAP,
): { text: string; truncated: boolean } {
  if (text.length <= cap) return { text, truncated: false };
  return { text: `${text.slice(0, cap)}…\n\n[已截断，全文：${fullUrl}]`, truncated: true };
}

export interface WikiOutlineItem {
  level: number;
  title: string;
  offset: number;
}

/**
 * Extract Markdown (`#`/`##`/`###`) and MediaWiki (`== 标题 ==`) headings
 * with their character offsets so callers can jump directly via `offset` or `focus`.
 */
export function extractWikiOutline(text: string): WikiOutlineItem[] {
  const outline: WikiOutlineItem[] = [];
  const lines = text.split('\n');
  let pos = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const mdMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (mdMatch) {
      const headingTitle = mdMatch[2]!.trim();
      if (headingTitle) {
        outline.push({ level: mdMatch[1]!.length, title: headingTitle, offset: pos });
      }
    } else {
      const mwMatch = /^(={2,6})\s*(.+?)\s*\1\s*$/.exec(trimmed);
      if (mwMatch) {
        const headingTitle = mwMatch[2]!.trim();
        if (headingTitle) {
          outline.push({
            level: Math.max(1, mwMatch[1]!.length - 1),
            title: headingTitle,
            offset: pos,
          });
        }
      }
    }
    pos += line.length + 1;
  }
  return outline;
}

export function coerceWikiReadParams(params: Record<string, unknown>): {
  offset?: number;
  focus?: string;
  maxChars?: number;
  refresh: boolean;
} {
  let offset: number | undefined;
  if (typeof params.offset === 'number' && Number.isFinite(params.offset) && params.offset >= 0) {
    offset = Math.trunc(params.offset);
  }
  const focusRaw = typeof params.focus === 'string' ? params.focus.trim() : '';
  const focus = focusRaw || undefined;
  let maxChars: number | undefined;
  if (
    typeof params.maxChars === 'number' &&
    Number.isFinite(params.maxChars) &&
    params.maxChars >= 1
  ) {
    maxChars = Math.round(params.maxChars);
  }
  const refresh = params.refresh === true;
  return { offset, focus, maxChars, refresh };
}

// ── Merge / format (exported for tests) ──

/**
 * Merge per-site hit lists with EXACT-title dedup. Groups must arrive in
 * priority order (registry order — official first); the first occurrence of a
 * title wins (official priority, D8).
 */
export function mergeSearchHits(
  groups: ReadonlyArray<{ site: WikiSite; hits: readonly WikiSearchHit[] }>,
): WikiSearchHit[] {
  const seen = new Set<string>();
  const out: WikiSearchHit[] = [];
  for (const group of groups) {
    for (const hit of group.hits) {
      if (seen.has(hit.title)) continue;
      seen.add(hit.title);
      out.push({ ...hit });
    }
  }
  return out;
}

/** Markdown hit list: numbered title+site, URL, optional snippet; notes last. */
export function formatSearchOutput(
  query: string,
  hits: readonly WikiSearchHit[],
  notes: readonly string[] = [],
): string {
  const head = `「${query}」的 wiki 搜索结果（${hits.length} 条）：`;
  const blocks = hits.map((hit, i) => {
    const lines = [`${i + 1}. **${hit.title}**（${hit.site}）`, `   ${hit.url}`];
    if (hit.snippet) lines.push(`   ${hit.snippet}`);
    return lines.join('\n');
  });
  const parts = [head, ...blocks];
  if (notes.length > 0) parts.push('', notes.join('\n'));
  return parts.join('\n\n');
}

// ── Fetch seam ──

/**
 * Default fetcher: netFetch → text → JSON.parse. Never throws — transport
 * failures (ResearchNetworkError incl. timeout/abort), non-2xx, and non-JSON
 * 2xx bodies all come back as `{ ok:false, error }` / json-less results the
 * callers degrade on. A 2xx body that parses but carries an api.php `error`
 * object is surfaced via `extractApiError` at the call site.
 */
export async function netFetchJson(url: string, signal: AbortSignal): Promise<WikiJsonResult> {
  try {
    const res = await netFetch(url, { signal });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const text = await res.text();
    try {
      return { ok: true, status: res.status, json: JSON.parse(text) as unknown };
    } catch {
      // 2xx non-JSON body — callers shape-check json and degrade.
      return { ok: true, status: res.status };
    }
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

// ── Shared helpers ──

function siteHost(site: WikiSite): string {
  try {
    return new URL(site.apiBaseUrl).hostname;
  } catch {
    return site.id;
  }
}

function resolveTargetSites(sites: readonly WikiSite[], siteId: string | undefined): WikiSite[] {
  if (!siteId || siteId === 'auto') return [...sites];
  const explicitBwikiSlug = parseBwikiExplicitSiteId(siteId);
  if (explicitBwikiSlug) {
    const parent = sites.find((s) => s.id === 'bwiki' || s.subSiteMode === 'bwiki');
    return parent ? [makeBwikiSubSite(parent, explicitBwikiSlug)] : [];
  }
  const found = sites.find((s) => s.id === siteId);
  return found ? [found] : [];
}

const BWIKI_SUBSITE_HINT =
  "未从关键词自动识别 BWIKI 游戏子站（BWIKI 为分游戏子站架构）；请指定 site='bwiki:<游戏代号>'（如 bwiki:umamusume、bwiki:ys、bwiki:sr、bwiki:ba、bwiki:fgo、bwiki:zzz、bwiki:mc、bwiki:arknights）。";

function knownSiteList(sites: readonly WikiSite[]): string {
  return sites
    .map((s) => (s.subSiteMode === 'bwiki' ? `${s.id}（或 bwiki:<游戏代号>）` : s.id))
    .join('、');
}

function describeFetchFailure(res: WikiJsonResult): string {
  if (!res.ok) {
    if (res.status === 404) return `词条不存在（${res.error ?? 'HTTP 404'}）`;
    return res.error ?? `HTTP ${res.status}`;
  }
  if (res.json === undefined) return '响应不是合法 JSON';
  const apiError = extractApiError(res.json);
  if (apiError) return apiError;
  return '响应格式异常';
}

// ── wiki_search handler ──

/**
 * Hand-coerced search params (no zod in this package — mirror
 * genreContractHandlers coerce helpers). Invalid shapes → undefined fields the
 * handler degrades on; limit is clamped into [1, 10] (LLM params never reach
 * a URL raw).
 */
export function coerceSearchParams(params: Record<string, unknown>): {
  query?: string;
  site?: string;
  limit?: number;
} {
  const query = typeof params.query === 'string' ? params.query : undefined;
  const site = typeof params.site === 'string' && params.site.length > 0 ? params.site : undefined;
  let limit: number | undefined;
  if (typeof params.limit === 'number' && Number.isFinite(params.limit)) {
    limit = Math.min(Math.max(Math.round(params.limit), SEARCH_LIMIT_MIN), SEARCH_LIMIT_MAX);
  }
  return { query, site, limit };
}

/** One per-site search outcome（E10.4 materials:search-online 合并消费面）。 */
export interface WikiSiteSearchEntry {
  site: WikiSite;
  hits: WikiSearchHit[];
  error?: string;
}

export interface WikiSiteSearchInput {
  /** 本轮目标站（handler = resolveTargetSites 结果；search-online = 全注册表）。 */
  sites: readonly WikiSite[];
  query: string;
  limit: number;
  /** SSRF allowlist（调用方按 wikiOutboundAllowlist(sites) 装配——信任=加入 allowlist）。 */
  allowlist: readonly string[];
  signal: AbortSignal;
  /** Per-host throttle gate（缺省模块级 defaultWikiGate）。 */
  gate?: EngineGate;
  /** JSON fetcher seam（缺省 netFetchJson）。 */
  fetchJson?: WikiJsonFetcher;
  /** SSRF guard seam（缺省 assertPublicHttpUrl）。 */
  guard?: (url: string, allowlist: readonly string[]) => Promise<void>;
}

/**
 * Per-site wiki search core (multi-site CONCURRENT + bilingual CJK/EN auto-splitting).
 * Distinct hosts execute in parallel while per-host `EngineGate` still throttles
 * same-host requests; returned array preserves original site priority order so
 * `mergeSearchHits` keeps deterministic official-first dedup.
 */
export async function runWikiSiteSearches(
  input: WikiSiteSearchInput,
): Promise<WikiSiteSearchEntry[]> {
  const gate = input.gate ?? defaultWikiGate;
  const fetchJson = input.fetchJson ?? netFetchJson;
  const guard = input.guard ?? assertPublicHttpUrl;
  const bilingual = splitBilingualQueryVariants(input.query);

  type SiteTask = { kind: 'skipped'; site: WikiSite } | { kind: 'query'; site: WikiSite };
  const orderedTasks: SiteTask[] = [];
  for (const site of input.sites) {
    if (site.subSiteMode === 'bwiki') {
      const matched = resolveBwikiSubSitesForText(site, input.query);
      if (matched.length === 0) {
        orderedTasks.push({ kind: 'skipped', site });
      } else {
        for (const sub of matched) orderedTasks.push({ kind: 'query', site: sub });
      }
      continue;
    }
    orderedTasks.push({ kind: 'query', site });
  }

  const queryOneSite = async (
    site: WikiSite,
    q: string,
  ): Promise<{ hits: WikiSearchHit[]; error?: string }> => {
    if (input.signal.aborted) return { hits: [] };
    const url =
      site.searchKind === 'fulltext'
        ? fulltextSearchUrl(site, q, input.limit)
        : opensearchUrl(site, q, input.limit);
    await gate.acquire(siteHost(site));
    if (input.signal.aborted) return { hits: [] };
    let guarded: WikiJsonResult | null = null;
    try {
      await guard(url, input.allowlist);
    } catch (err) {
      guarded = { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
    const res = guarded ?? (await fetchJson(url, input.signal));
    if (!res.ok || res.json === undefined || extractApiError(res.json) !== undefined) {
      return { hits: [], error: describeFetchFailure(res) };
    }
    const hits =
      site.searchKind === 'fulltext'
        ? parseFulltextSearchResponse(res.json, site)
        : parseOpenSearchResponse(res.json, site);
    return { hits };
  };

  return Promise.all(
    orderedTasks.map(async (task): Promise<WikiSiteSearchEntry> => {
      if (task.kind === 'skipped') return { site: task.site, hits: [] };
      if (input.signal.aborted) return { site: task.site, hits: [] };

      const site = task.site;
      const lang = resolveWikiSiteLanguage(site);
      // Determine optimal sub-query order for mixed CJK+English queries
      const subQueries: string[] = [];
      if (lang === 'latin' && bilingual.latin) {
        subQueries.push(bilingual.latin, input.query);
      } else if (lang === 'cjk' && bilingual.cjk) {
        subQueries.push(input.query, bilingual.cjk);
      } else {
        subQueries.push(input.query);
        if (bilingual.latin) subQueries.push(bilingual.latin);
        if (bilingual.cjk) subQueries.push(bilingual.cjk);
      }

      const uniqueSubQueries = [...new Set(subQueries.filter(Boolean))];
      const collected: WikiSearchHit[] = [];
      const seenTitles = new Set<string>();
      let firstError: string | undefined;

      for (const sq of uniqueSubQueries) {
        if (input.signal.aborted) break;
        const r = await queryOneSite(site, sq);
        if (r.error && !firstError) firstError = r.error;
        for (const h of r.hits) {
          if (seenTitles.has(h.title)) continue;
          seenTitles.add(h.title);
          collected.push(h);
        }
        // If primary query already produced healthy hits, skip extra sub-query calls
        if (collected.length >= Math.min(3, input.limit)) break;
      }

      if (collected.length > 0) return { site, hits: collected.slice(0, input.limit) };
      return { site, hits: [], ...(firstError ? { error: firstError } : {}) };
    }),
  );
}

async function defaultDiscoverDynamicWikiSites(
  query: string,
  signal: AbortSignal,
): Promise<WikiSite[]> {
  if (signal.aborted) return [];
  const bilingual = splitBilingualQueryVariants(query);
  const coreTerm = bilingual.latin ?? query;
  const siteFilter = DYNAMIC_WIKI_FARM_DOMAINS.map((d) => `site:${d}`).join(' OR ');
  const discoveryQuery = `${coreTerm} (${siteFilter})`;
  const urls: string[] = [];

  try {
    if (await isManagedEngineReady()) {
      const res = await managedSearch({ query: discoveryQuery, maxResults: 8, timeoutMs: 8_000 });
      if (res.ok) {
        for (const hit of res.hits) urls.push(hit.url);
      }
    }
  } catch {
    // Fall through to built-in web search
  }

  if (urls.length === 0 && !signal.aborted) {
    try {
      const { outcome } = await runWebSearchCore(
        coreTerm,
        signal,
        {},
        {
          includeDomains: [...DYNAMIC_WIKI_FARM_DOMAINS],
          limit: 6,
        },
      );
      for (const hit of outcome.hits) urls.push(hit.url);
    } catch {
      // Best-effort discovery
    }
  }

  return extractDynamicWikiSitesFromUrls(urls, 2);
}

export function createWikiSearchHandler(deps: WikiHandlerDeps = {}): ToolHandler {
  const resolveSites = (): readonly WikiSite[] => deps.sites ?? resolveActiveSites();
  const gate = deps.gate ?? defaultWikiGate;
  const fetchJson = deps.fetchJson ?? netFetchJson;
  const guard = deps.guard ?? assertPublicHttpUrl;

  return async ({ params, abort }) => {
    const sites = resolveSites();
    const coerced = coerceSearchParams(params);
    const query = coerced.query?.trim();
    if (!query) {
      return {
        title: 'wiki_search',
        output: '搜索参数无效，请提供搜索词（query 字符串）。',
        metadata: { query: '', count: 0, hits: [] },
      };
    }
    const limit = coerced.limit ?? DEFAULT_SEARCH_LIMIT;

    const targets = resolveTargetSites(sites, coerced.site);
    if (targets.length === 0) {
      return {
        title: 'wiki_search',
        output: `未知站点「${coerced.site}」。可用站点：${knownSiteList(sites)}，或 site='auto'（默认，多站并发合并去重）。`,
        metadata: { query, count: 0, hits: [] },
      };
    }

    const allowlist = wikiOutboundAllowlist(sites);
    const perSite = await runWikiSiteSearches({
      sites: targets,
      query,
      limit,
      allowlist,
      signal: abort,
      gate,
      fetchJson,
      guard,
    });

    let merged = mergeSearchHits(perSite.map((p) => ({ site: p.site, hits: p.hits }))).slice(
      0,
      limit,
    );

    // Dynamic wiki-farm discovery (Miraheze / Fandom / Paradox / Huiji / wiki.gg)
    // when auto-mode preset hits are sparse (< 3) and discovery is available.
    const isAutoSite = !coerced.site || coerced.site === 'auto';
    const discoverFn =
      deps.discoverDynamicSites ??
      (deps.fetchJson === undefined ? defaultDiscoverDynamicWikiSites : undefined);
    if (isAutoSite && merged.length < 3 && discoverFn && !abort.aborted) {
      try {
        const dynamicSites = await discoverFn(query, abort);
        const existingBases = new Set(targets.map((s) => s.apiBaseUrl.toLowerCase()));
        const freshDynamic = dynamicSites.filter(
          (s) => !existingBases.has(s.apiBaseUrl.toLowerCase()),
        );
        if (freshDynamic.length > 0 && !abort.aborted) {
          const dynamicAllowlist = [...allowlist, ...wikiOutboundAllowlist(freshDynamic)];
          const dynamicResults = await runWikiSiteSearches({
            sites: freshDynamic,
            query,
            limit,
            allowlist: dynamicAllowlist,
            signal: abort,
            gate,
            fetchJson,
            guard,
          });
          perSite.push(...dynamicResults);
          merged = mergeSearchHits(perSite.map((p) => ({ site: p.site, hits: p.hits }))).slice(
            0,
            limit,
          );
        }
      } catch {
        // Dynamic discovery is best-effort
      }
    }

    const notes: string[] = [];
    const errors: { site: string; error: string }[] = [];
    for (const p of perSite) {
      if (p.error) {
        notes.push(`${p.site.name}（${p.site.id}）查询失败：${p.error}`);
        errors.push({ site: p.site.id, error: p.error });
      }
    }
    const opensearchMissed = perSite.some(
      (p) => p.site.searchKind === 'opensearch' && !p.error && p.hits.length === 0,
    );
    const bwikiUnmatched = perSite.some(
      (p) => p.site.subSiteMode === 'bwiki' && !p.error && p.hits.length === 0,
    );
    const prefixHint =
      "提示：官方站仅支持标题前缀搜索——可尝试更短的前缀，或指定 site='moegirl-uk' 用镜像站全文搜索。";

    let output: string;
    if (merged.length === 0) {
      output = `未找到与「${query}」相关的词条。`;
      if (opensearchMissed) output += `\n${prefixHint}`;
      if (bwikiUnmatched) output += `\n提示：${BWIKI_SUBSITE_HINT}`;
      if (notes.length > 0) output += `\n${notes.join('\n')}`;
    } else {
      if (opensearchMissed)
        notes.push('注：官方站（前缀搜索）无命中，以上结果来自其他站点的全文搜索。');
      output = formatSearchOutput(query, merged, notes);
    }

    return {
      title: `wiki_search: ${query.slice(0, 40)}`,
      output,
      metadata: { query, count: merged.length, hits: merged, errors },
    };
  };
}

// ── wiki_read handler ──

interface ReadSuccessArgs {
  site: Pick<WikiSite, 'id' | 'name'>;
  url: string;
  pageTitle: string;
  wikitext: string;
  alreadyCleaned?: boolean;
  license?: WikiLicense;
  via: 'rest' | 'rest-fallback' | 'mirror-parse' | 'cache';
  cacheHit?: boolean;
  cacheKey?: string;
  fetchedAtMs?: number;
  offset?: number;
  focus?: string;
  maxChars?: number;
}

function buildReadSuccess(args: ReadSuccessArgs): ToolExecuteResponse {
  const cleaned = args.alreadyCleaned ? args.wikitext : cleanWikitext(args.wikitext);
  const sourceTotalChars = cleaned.length;
  const focused = args.focus ? focusFilter(cleaned, args.focus) : cleaned;
  const focusMiss = Boolean(args.focus && !focused && cleaned.trim().length > 0);
  const filteredByFocus = Boolean(args.focus && !focusMiss && focused.length < cleaned.length);
  const viewText = focusMiss ? '' : focused;

  const pageSize = args.maxChars ?? WIKITEXT_CAP;
  const offset = Math.min(args.offset ?? 0, viewText.length);
  const slice = viewText.slice(offset, offset + pageSize);
  const nextOffset = offset + slice.length < viewText.length ? offset + slice.length : null;
  const truncated = offset > 0 || nextOffset !== null;
  const outline = truncated ? extractWikiOutline(viewText) : [];

  const bodyText = truncated
    ? `${slice}${nextOffset !== null ? '…' : ''}\n\n[已截断，当前显示 ${offset}–${offset + slice.length} / 共 ${viewText.length} 字符${nextOffset !== null ? `；传 offset=${nextOffset} 可继续翻页续读` : '（已读至末尾）'}；全文：${args.url}]`
    : slice;

  const lines = [`# ${args.pageTitle}`, '', bodyText];

  if (outline.length > 0) {
    const tocLines: string[] = ['章节目录（可用 focus="关键词" 或传 offset 跳读目标章节）：'];
    let tocChars = tocLines[0]!.length;
    for (const item of outline.slice(0, 60)) {
      const indent = '  '.repeat(Math.max(0, item.level - 1));
      const row = `${indent}- [offset=${item.offset}] ${item.title}`;
      if (tocChars + row.length + 1 > 3_000) break;
      tocLines.push(row);
      tocChars += row.length + 1;
    }
    if (tocLines.length > 1) lines.push('', tocLines.join('\n'));
  }

  if (focusMiss) {
    lines.push(
      '',
      '注：未找到匹配 focus 的段落（focusMiss）——词条正文存在但无命中；清空 focus 重新调用可取全文。',
    );
  } else if (filteredByFocus) {
    lines.push(
      '',
      `注：focus 已筛选词条正文（命中 ${viewText.length} / 原文 ${sourceTotalChars} 字符）；需要全文请清空 focus 重新调用。`,
    );
  }

  lines.push('', '---', `来源: ${args.url}`);
  if (args.license && (args.license.title || args.license.url)) {
    lines.push(`许可: ${args.license.title}${args.license.url ? `（${args.license.url}）` : ''}`);
  }
  const fetchedDate = new Date(args.fetchedAtMs ?? Date.now()).toISOString().slice(0, 10);
  lines.push(`检索日期: ${fetchedDate}`);
  if (args.cacheHit) {
    lines.push(`备注: 来自本项目考据缓存池（抓取于 ${fetchedDate}）；传 refresh: true 可联网强刷`);
  } else if (args.via === 'mirror-parse') {
    lines.push(`备注: 主站读取失败，已降级镜像站（${args.site.name}）api.php 解析。`);
  } else if (args.via === 'rest-fallback') {
    lines.push(`备注: 主站读取失败，已降级备用站（${args.site.name}）。`);
  }
  return {
    title: `wiki_read: ${args.pageTitle.slice(0, 40)}`,
    output: lines.join('\n'),
    metadata: {
      title: args.pageTitle,
      site: args.site.id,
      url: args.url,
      license: args.license,
      chars: bodyText.length,
      totalChars: viewText.length,
      sourceTotalChars,
      offset,
      nextOffset,
      truncated,
      via: args.via,
      cacheHit: Boolean(args.cacheHit),
      ...(args.cacheKey ? { cacheKey: args.cacheKey } : {}),
      ...(outline.length > 0 ? { outline } : {}),
      filteredByFocus,
      focusMiss,
    },
  };
}

export function createWikiReadHandler(deps: WikiHandlerDeps = {}): ToolHandler {
  const resolveSites = (): readonly WikiSite[] => deps.sites ?? resolveActiveSites();
  const gate = deps.gate ?? defaultWikiGate;
  const fetchJson = deps.fetchJson ?? netFetchJson;
  const guard = deps.guard ?? assertPublicHttpUrl;
  const now = deps.now ?? Date.now;

  /** Guarded fetch: an SSRF block degrades into a failed WikiJsonResult. */
  const guardedFetch = async (
    url: string,
    allowlist: readonly string[],
    signal: AbortSignal,
  ): Promise<WikiJsonResult> => {
    try {
      await guard(url, allowlist);
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
    return fetchJson(url, signal);
  };

  return async ({ params, projectDir, abort, readContext }) => {
    const sites = resolveSites();
    const readOpts = coerceWikiReadParams(params);
    const rawUrlParam =
      typeof params.url === 'string' && params.url.trim() ? params.url.trim() : undefined;
    const rawTitleParam = typeof params.title === 'string' ? params.title.trim() : '';
    const urlInput =
      rawUrlParam ?? (/^https?:\/\//i.test(rawTitleParam) ? rawTitleParam : undefined);

    const tryCacheHit = (
      cacheKey: string,
      fallbackSite: Pick<WikiSite, 'id' | 'name'>,
    ): ToolExecuteResponse | null => {
      if (readOpts.refresh || !projectDir?.trim()) return null;
      const cached = getResearchCacheEntry({
        projectPath: projectDir,
        cacheKey,
        ...(readContext !== undefined ? { readContext } : {}),
      });
      if (!cached) return null;
      return buildReadSuccess({
        site: { id: cached.siteId ?? fallbackSite.id, name: cached.siteId ?? fallbackSite.name },
        url: cached.finalUrl || cached.url,
        pageTitle: cached.title,
        wikitext: cached.contentMarkdown,
        alreadyCleaned: true,
        via: 'cache',
        cacheHit: true,
        cacheKey,
        fetchedAtMs: cached.fetchedAtMs,
        offset: readOpts.offset,
        focus: readOpts.focus,
        maxChars: readOpts.maxChars,
      });
    };

    const storeAndBuild = (
      args: Omit<ReadSuccessArgs, 'alreadyCleaned' | 'offset' | 'focus' | 'maxChars'>,
      cacheKey: string,
    ): ToolExecuteResponse => {
      const cleaned = cleanWikitext(args.wikitext);
      if (projectDir?.trim()) {
        upsertResearchCacheEntry({
          projectPath: projectDir,
          cacheKey,
          sourceKind: 'wiki',
          url: args.url,
          finalUrl: args.url,
          siteId: args.site.id,
          title: args.pageTitle,
          contentMarkdown: cleaned,
          fetchedAtMs: now(),
          ...(readContext !== undefined ? { readContext } : {}),
        });
      }
      return buildReadSuccess({
        ...args,
        wikitext: cleaned,
        alreadyCleaned: true,
        cacheKey,
        fetchedAtMs: now(),
        offset: readOpts.offset,
        focus: readOpts.focus,
        maxChars: readOpts.maxChars,
      });
    };

    // Dynamic MediaWiki URL reading: accept any MediaWiki article URL directly
    if (urlInput) {
      const dynamic = parseMediaWikiUrlToSite(urlInput);
      if (!dynamic) {
        return {
          title: `wiki_read: ${urlInput.slice(0, 40)}`,
          output: `无法从 URL 解析 MediaWiki 词条地址：${urlInput}。可改用 web_fetch 抓取该网页。`,
          metadata: { title: urlInput, error: 'invalid-wiki-url' },
        };
      }
      const dynSite = dynamic.site;
      const dynTitle = dynamic.title;
      const dynCacheKey = buildWikiCacheKey(dynSite.id, dynTitle);
      const cachedHit = tryCacheHit(dynCacheKey, dynSite);
      if (cachedHit) return cachedHit;

      const dynAllowlist = wikiOutboundAllowlist([dynSite]);
      const parseUrl = parsePageUrl(dynSite, dynTitle);
      await gate.acquire(siteHost(dynSite));
      const parseRes = await guardedFetch(parseUrl, dynAllowlist, abort);
      if (
        parseRes.ok &&
        parseRes.json !== undefined &&
        extractApiError(parseRes.json) === undefined
      ) {
        const parsed = extractParseWikitext(parseRes.json);
        if (parsed) {
          return storeAndBuild(
            {
              site: dynSite,
              url: articleUrl(dynSite, parsed.title || dynTitle),
              pageTitle: parsed.title || dynTitle,
              wikitext: parsed.wikitext,
              via: 'rest',
            },
            dynCacheKey,
          );
        }
      }
      const restUrl = restPageUrl(dynSite, dynTitle);
      await gate.acquire(siteHost(dynSite));
      const restRes = await guardedFetch(restUrl, dynAllowlist, abort);
      if (restRes.ok && restRes.json !== undefined && extractApiError(restRes.json) === undefined) {
        const page = parseRestPage(restRes.json);
        if (page) {
          return storeAndBuild(
            {
              site: dynSite,
              url: articleUrl(dynSite, page.title || dynTitle),
              pageTitle: page.title || dynTitle,
              wikitext: page.wikitext,
              license: page.license,
              via: 'rest',
            },
            dynCacheKey,
          );
        }
      }
      return {
        title: `wiki_read: ${dynTitle.slice(0, 40)}`,
        output: `动态读取 MediaWiki 词条「${dynTitle}」（${dynSite.name}）失败：${describeFetchFailure(parseRes)}；可改用 web_fetch 直接抓取 ${urlInput}。`,
        metadata: {
          title: dynTitle,
          site: dynSite.id,
          url: urlInput,
          error: describeFetchFailure(parseRes),
        },
      };
    }

    const title = rawTitleParam;
    if (!title) {
      return {
        title: 'wiki_read',
        output:
          '参数无效，请提供词条标题（title 字符串）或 MediaWiki 词条 URL。建议先用 wiki_search 拿准确标题——词条名常用全角括号，如「阿米娅（明日方舟）」。',
        metadata: { title: '', error: 'invalid-params' },
      };
    }
    const siteId =
      typeof params.site === 'string' && params.site.length > 0
        ? params.site
        : DEFAULT_READ_SITE_ID;
    const explicitBwikiSlug = parseBwikiExplicitSiteId(siteId);
    const bwikiParent = sites.find((s) => s.id === 'bwiki' || s.subSiteMode === 'bwiki');
    const primary = explicitBwikiSlug
      ? bwikiParent
        ? makeBwikiSubSite(bwikiParent, explicitBwikiSlug)
        : undefined
      : sites.find((s) => s.id === siteId);
    if (!primary) {
      return {
        title: `wiki_read: ${title}`,
        output: `未知站点「${siteId}」。可用站点：${knownSiteList(sites)}。`,
        metadata: { title, site: siteId, error: 'unknown-site' },
      };
    }

    const cacheKey = buildWikiCacheKey(siteId, title);
    const cachedHit = tryCacheHit(cacheKey, primary);
    if (cachedHit) return cachedHit;

    const allowlist = wikiOutboundAllowlist(sites);
    const startedAt = now();
    const budgetLeft = (): boolean => now() - startedAt <= WIKI_READ_TOTAL_BUDGET_MS;

    const tryReadConcreteSite = async (
      site: WikiSite,
      mode: 'primary' | 'fallback',
    ): Promise<{ ok: true; response: ToolExecuteResponse } | { ok: false; error: string }> => {
      const useParse =
        site.id.startsWith('bwiki:') || (mode === 'fallback' && site.fulltextOnMirror === true);
      const targetUrl = useParse ? parsePageUrl(site, title) : restPageUrl(site, title);
      await gate.acquire(siteHost(site));
      const res = await guardedFetch(targetUrl, allowlist, abort);
      if (!res.ok || res.json === undefined || extractApiError(res.json) !== undefined) {
        return { ok: false, error: describeFetchFailure(res) };
      }
      if (useParse) {
        const parsed = extractParseWikitext(res.json);
        if (!parsed) return { ok: false, error: '响应格式异常' };
        return {
          ok: true,
          response: storeAndBuild(
            {
              site,
              url: targetUrl,
              pageTitle: parsed.title || title,
              wikitext: parsed.wikitext,
              // P24: moegirl mirror api.php parse carries no license field; avoid mislabeling non-moegirl sites.
              ...(site.id.startsWith('bwiki:') ? {} : { license: MOEGIRL_MIRROR_LICENSE }),
              via: mode === 'primary' ? 'rest' : 'mirror-parse',
            },
            cacheKey,
          ),
        };
      }
      const page = parseRestPage(res.json);
      if (!page) return { ok: false, error: '响应格式异常' };
      return {
        ok: true,
        response: storeAndBuild(
          {
            site,
            url: targetUrl,
            pageTitle: page.title || title,
            wikitext: page.wikitext,
            license: page.license,
            via: mode === 'primary' ? 'rest' : 'rest-fallback',
          },
          cacheKey,
        ),
      };
    };

    const failures: string[] = [];

    // 1) Primary: rest.php/v1/page (or BWIKI sub-site api.php parse).
    if (primary.subSiteMode === 'bwiki') {
      const matchedSubs = resolveBwikiSubSitesForText(primary, title);
      if (matchedSubs.length === 0) {
        failures.push(`${primary.name}：${BWIKI_SUBSITE_HINT}`);
      } else {
        for (const subSite of matchedSubs) {
          if (abort.aborted || !budgetLeft()) break;
          const attempt = await tryReadConcreteSite(subSite, 'primary');
          if (attempt.ok) return attempt.response;
          failures.push(`${subSite.name}：${attempt.error}`);
        }
      }
      getLogger().warn(
        { site: primary.id, title, error: failures.join('；') },
        'wiki_read: primary source failed',
      );
    } else {
      const primaryAttempt = await tryReadConcreteSite(primary, 'primary');
      if (primaryAttempt.ok) return primaryAttempt.response;
      getLogger().warn(
        { site: primary.id, title, error: primaryAttempt.error },
        'wiki_read: primary source failed',
      );
      failures.push(`${primary.name}：${primaryAttempt.error}`);
    }

    // 2) Degradation: try every OTHER site — mirror-capable sites via
    //    api.php?action=parse (D8 mirror path), others via their rest.php,
    //    and BWIKI via matched game sub-sites (never blind 404 against /ys or root).
    //    P17: the loop honors the tool abort (each site reports「已取消」) and
    //    ONE 30s total budget across primary + all fallbacks.
    let aborted = false;
    let budgetExhausted = false;
    for (const fallback of sites) {
      if (
        fallback.id === primary.id ||
        (primary.id.startsWith('bwiki:') && fallback.subSiteMode === 'bwiki')
      )
        continue;
      if (abort.aborted) {
        aborted = true;
        break;
      }
      if (!budgetLeft()) {
        failures.push(`降级总预算耗尽（${WIKI_READ_TOTAL_BUDGET_MS}ms），剩余站点未尝试。`);
        break;
      }
      if (fallback.subSiteMode === 'bwiki') {
        const matchedSubs = resolveBwikiSubSitesForText(fallback, title);
        if (matchedSubs.length === 0) {
          failures.push(`${fallback.name}：${BWIKI_SUBSITE_HINT}`);
          continue;
        }
        for (const subSite of matchedSubs) {
          if (abort.aborted) {
            aborted = true;
            break;
          }
          if (!budgetLeft()) {
            failures.push(`降级总预算耗尽（${WIKI_READ_TOTAL_BUDGET_MS}ms），剩余站点未尝试。`);
            budgetExhausted = true;
            break;
          }
          const attempt = await tryReadConcreteSite(subSite, 'fallback');
          if (attempt.ok) return attempt.response;
          failures.push(`${subSite.name}：${attempt.error}`);
        }
        if (aborted || budgetExhausted) break;
        continue;
      }
      const attempt = await tryReadConcreteSite(fallback, 'fallback');
      if (attempt.ok) return attempt.response;
      failures.push(`${fallback.name}：${attempt.error}`);
    }

    // 3) Every source failed — friendly summary, never a throw (R8). P17: an
    //    aborted run is「已取消」, not「全站失败」.
    if (aborted || abort.aborted) {
      return {
        title: `wiki_read: ${title}`,
        output: `词条「${title}」读取已取消。`,
        metadata: { title, site: primary.id, error: 'aborted' },
      };
    }
    getLogger().warn({ title, failures }, 'wiki_read: all sources failed');
    emitRuntimeIncident({
      subsystem: 'web-search',
      category: 'degraded',
      tier: 'C',
      dedupeKey: 'wiki-read:all-failed',
      title: `词条检索全源失败（${title.slice(0, 40)}）`,
      summary: failures.join('；'),
    });
    return {
      title: `wiki_read: ${title}`,
      output: `词条「${title}」读取失败：\n${failures.map((f) => `- ${f}`).join('\n')}\n可先用 wiki_search 确认准确标题（词条名常用全角括号），或稍后重试。`,
      metadata: { title, site: primary.id, error: failures.join('；') },
    };
  };
}

// Default handlers wired into toolExecution (ids align with the agent-side
// remoteToolProxy registrations in agent/src/tool/builtin.ts).
export const wikiSearchHandler: ToolHandler = createWikiSearchHandler();
export const wikiReadHandler: ToolHandler = createWikiReadHandler();
