/**
 * L0 MediaWiki Structured Fast Lane.
 *
 * Detects known MediaWiki article URLs (Wikipedia, Wikidata, Miraheze, Fandom,
 * Paradox Wikis, Moegirl / mirror, Huiji Wiki, PRTS, BWIKI, wiki.gg) and
 * retrieves server-evaluated clean HTML directly via
 * `api.php?action=parse&page=<T>&prop=text|sections|displaytitle&format=json&formatversion=2`.
 *
 * Skipping full page skins avoids WAF / JS-challenge walls, MoeSkin `<template>`
 * quirks, and heavy nav chrome. When an origin blocks `action=parse` (e.g.
 * `zh.moegirl.org.cn`), automatically falls back to its mirror `action=parse`
 * or `rest.php/v1/page/<T>`.
 */
import { netFetch, readTextWithCap, RESEARCH_UA } from '../netFetch';

export type MediaWikiSiteKind =
  | 'wikipedia'
  | 'wikidata'
  | 'miraheze'
  | 'fandom'
  | 'paradox'
  | 'moegirl'
  | 'huiji'
  | 'prts'
  | 'bwiki'
  | 'wikigg';

export interface MediaWikiTarget {
  siteKind: MediaWikiSiteKind;
  /** API root without trailing slash (e.g. `https://en.wikipedia.org/w`, `https://prts.wiki`). */
  apiBaseUrl: string;
  /** Decoded article title (underscores normalized to spaces). */
  title: string;
  /** Canonical human-facing URL for link resolution. */
  canonicalArticleUrl: string;
  /** True when the origin blocks `action=parse` (e.g. zh.moegirl.org.cn). */
  parseBlockedOnOrigin?: boolean;
  /** Mirror API root when origin blocks parse (e.g. https://moegirl.uk). */
  mirrorApiBaseUrl?: string;
  /** Optional Wikipedia language variant (e.g. zh-cn, zh-tw). */
  variant?: string;
}

export interface MediaWikiSectionInfo {
  level: number;
  line: string;
  index: string;
  anchor?: string;
}

export interface MediaWikiFastLaneResult {
  target: MediaWikiTarget;
  /** Server-rendered HTML (`format: 'html'`) or raw wikitext (`format: 'wikitext'`). */
  format: 'html' | 'wikitext';
  content: string;
  displayTitle: string;
  sections: MediaWikiSectionInfo[];
  finalUrl: string;
  apiUrl: string;
  via: 'mediawiki-parse' | 'mediawiki-mirror-parse' | 'mediawiki-rest';
}

export interface MediaWikiFastLaneJsonResponse {
  ok: boolean;
  status: number;
  json?: unknown;
  error?: string;
}

export type MediaWikiFastLaneFetcher = (
  url: string,
  signal?: AbortSignal,
) => Promise<MediaWikiFastLaneJsonResponse>;

export interface MediaWikiFastLaneOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  guard?: (url: string) => Promise<void>;
  fetchJson?: MediaWikiFastLaneFetcher;
}

const FAST_LANE_MAX_BYTES = 4 * 1024 * 1024;
const FAST_LANE_TIMEOUT_MS = 10_000;
const SKIP_NAMESPACES_RE =
  /^(?:Special|特殊|MediaWiki|Module|模块|Template_talk|Talk|User_talk|Help_talk):/i;
const ZH_WIKI_VARIANTS = new Set([
  'zh-cn',
  'zh-hans',
  'zh-hant',
  'zh-hk',
  'zh-mo',
  'zh-my',
  'zh-sg',
  'zh-tw',
]);

function safeDecodeTitle(raw: string): string {
  const trimmed = raw.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed;
  }
  return decoded.replace(/_/g, ' ').trim();
}

function isNonArticlePath(pathname: string, searchParams: URLSearchParams): boolean {
  const lowerPath = pathname.toLowerCase();
  if (
    lowerPath.endsWith('/api.php') ||
    lowerPath.includes('/rest.php') ||
    lowerPath.includes('/load.php') ||
    lowerPath.includes('/thumb.php')
  ) {
    return true;
  }
  const action = (searchParams.get('action') ?? '').toLowerCase();
  if (action && action !== 'view' && action !== 'render') return true;
  if (searchParams.has('diff') || searchParams.has('oldid') || searchParams.has('veaction'))
    return true;
  return false;
}

/**
 * Detect whether a URL points to a readable MediaWiki article supported by the
 * L0 structured fast lane. Returns `null` for non-wiki URLs, API endpoints,
 * edit/diff pages, or Special: pages.
 */
export function detectMediaWikiTarget(rawUrl: string): MediaWikiTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (isNonArticlePath(parsed.pathname, parsed.searchParams)) return null;

  const host = parsed.hostname.toLowerCase();
  const origin = parsed.origin;
  const pathname = parsed.pathname;

  // 1) Wikipedia (*.wikipedia.org) — /wiki/<T> or /zh-cn/<T> or /w/index.php?title=<T>
  if (/^[a-z0-9-]+\.(?:m\.)?wikipedia\.org$/.test(host)) {
    const canonicalHost = host.replace(/\.m\.wikipedia\.org$/, '.wikipedia.org');
    const canonicalOrigin = `${parsed.protocol}//${canonicalHost}`;
    const apiBaseUrl = `${canonicalOrigin}/w`;
    let rawTitle = '';
    let variant: string | undefined;

    if (pathname.startsWith('/wiki/')) {
      rawTitle = pathname.slice('/wiki/'.length);
    } else if (/^\/w\/index\.php$/i.test(pathname) && parsed.searchParams.get('title')) {
      rawTitle = parsed.searchParams.get('title') ?? '';
    } else {
      const segMatch = /^\/([a-z]{2}(?:-[a-z]{2,4})?)\/(.+)$/i.exec(pathname);
      if (segMatch && ZH_WIKI_VARIANTS.has(segMatch[1]!.toLowerCase())) {
        variant = segMatch[1]!.toLowerCase();
        rawTitle = segMatch[2]!;
      }
    }
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title)) return null;
    return {
      siteKind: 'wikipedia',
      apiBaseUrl,
      title,
      canonicalArticleUrl: `${canonicalOrigin}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      ...(variant ? { variant } : {}),
    };
  }

  // 2) Wikidata
  if (host === 'www.wikidata.org' || host === 'm.wikidata.org') {
    const rawTitle = pathname.startsWith('/wiki/')
      ? pathname.slice('/wiki/'.length)
      : /^\/w\/index\.php$/i.test(pathname)
        ? (parsed.searchParams.get('title') ?? '')
        : '';
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title)) return null;
    return {
      siteKind: 'wikidata',
      apiBaseUrl: 'https://www.wikidata.org/w',
      title,
      canonicalArticleUrl: `https://www.wikidata.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
    };
  }

  // 3) Miraheze (*.miraheze.org)
  if (
    (/^[a-z0-9-]+\.miraheze\.org$/.test(host) && host !== 'meta.miraheze.org') ||
    host === 'meta.miraheze.org'
  ) {
    const rawTitle = pathname.startsWith('/wiki/')
      ? pathname.slice('/wiki/'.length)
      : /^\/w\/index\.php$/i.test(pathname)
        ? (parsed.searchParams.get('title') ?? '')
        : '';
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title)) return null;
    return {
      siteKind: 'miraheze',
      apiBaseUrl: `${origin}/w`,
      title,
      canonicalArticleUrl: `${origin}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
    };
  }

  // 4) Fandom (*.fandom.com/wiki/<T> or *.fandom.com/<lang>/wiki/<T>)
  if (/^[a-z0-9-]+\.fandom\.com$/.test(host)) {
    const langWiki = /^\/([a-z]{2}(?:-[a-z]{2,4})?)\/wiki\/(.+)$/i.exec(pathname);
    if (langWiki) {
      const lang = langWiki[1]!;
      const title = safeDecodeTitle(langWiki[2]!);
      if (!title || SKIP_NAMESPACES_RE.test(title)) return null;
      return {
        siteKind: 'fandom',
        apiBaseUrl: `${origin}/${lang}`,
        title,
        canonicalArticleUrl: `${origin}/${lang}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      };
    }
    if (pathname.startsWith('/wiki/')) {
      const title = safeDecodeTitle(pathname.slice('/wiki/'.length));
      if (!title || SKIP_NAMESPACES_RE.test(title)) return null;
      return {
        siteKind: 'fandom',
        apiBaseUrl: origin,
        title,
        canonicalArticleUrl: `${origin}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      };
    }
    return null;
  }

  // 5) Paradox Wikis (*.paradoxwikis.com/<T>)
  if (/^[a-z0-9-]+\.paradoxwikis\.com$/.test(host)) {
    const rawTitle = pathname.startsWith('/wiki/')
      ? pathname.slice('/wiki/'.length)
      : /^\/index\.php$/i.test(pathname)
        ? (parsed.searchParams.get('title') ?? '')
        : pathname.slice(1);
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title) || title.includes('.php')) return null;
    return {
      siteKind: 'paradox',
      apiBaseUrl: origin,
      title,
      canonicalArticleUrl: `${origin}/${encodeURIComponent(title.replace(/ /g, '_'))}`,
    };
  }

  // 6) Moegirl (official zh/mzh.moegirl.org.cn + mirrors moegirl.uk / moegirl.icu)
  if (
    host === 'zh.moegirl.org.cn' ||
    host === 'mzh.moegirl.org.cn' ||
    host === 'moegirl.uk' ||
    host === 'moegirl.icu'
  ) {
    const rawTitle = /^\/index\.php$/i.test(pathname)
      ? (parsed.searchParams.get('title') ?? '')
      : pathname.startsWith('/zh-hans/') ||
          pathname.startsWith('/zh-hant/') ||
          pathname.startsWith('/zh-cn/') ||
          pathname.startsWith('/zh-tw/')
        ? pathname.replace(/^\/zh-[a-z]+\//i, '')
        : pathname.slice(1);
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title) || title.includes('.php')) return null;
    const isOfficial = host === 'zh.moegirl.org.cn' || host === 'mzh.moegirl.org.cn';
    return {
      siteKind: 'moegirl',
      apiBaseUrl: isOfficial ? 'https://zh.moegirl.org.cn' : origin,
      title,
      canonicalArticleUrl: `${isOfficial ? 'https://zh.moegirl.org.cn' : origin}/${encodeURIComponent(title)}`,
      ...(isOfficial ? { parseBlockedOnOrigin: true, mirrorApiBaseUrl: 'https://moegirl.uk' } : {}),
    };
  }

  // 7) Huiji Wiki (*.huijiwiki.com/wiki/<T>)
  if (/^[a-z0-9-]+\.huijiwiki\.com$/.test(host)) {
    const rawTitle = pathname.startsWith('/wiki/')
      ? pathname.slice('/wiki/'.length)
      : /^\/index\.php$/i.test(pathname)
        ? (parsed.searchParams.get('title') ?? '')
        : '';
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title)) return null;
    return {
      siteKind: 'huiji',
      apiBaseUrl: origin,
      title,
      canonicalArticleUrl: `${origin}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
    };
  }

  // 8) PRTS (prts.wiki/w/<T>)
  if (host === 'prts.wiki' || host === 'm.prts.wiki') {
    const rawTitle = pathname.startsWith('/w/')
      ? pathname.slice('/w/'.length)
      : /^\/index\.php$/i.test(pathname)
        ? (parsed.searchParams.get('title') ?? '')
        : '';
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title)) return null;
    return {
      siteKind: 'prts',
      apiBaseUrl: 'https://prts.wiki',
      title,
      canonicalArticleUrl: `https://prts.wiki/w/${encodeURIComponent(title)}`,
    };
  }

  // 9) BWIKI (wiki.biligame.com/<slug>/<T>)
  if (host === 'wiki.biligame.com') {
    const m = /^\/([a-z0-9][a-z0-9_-]{0,31})\/(.+)$/i.exec(pathname);
    if (!m) return null;
    const slug = m[1]!;
    const rawSeg = m[2]!;
    const rawTitle = /^index\.php$/i.test(rawSeg)
      ? (parsed.searchParams.get('title') ?? '')
      : rawSeg;
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title) || title.includes('.php')) return null;
    return {
      siteKind: 'bwiki',
      apiBaseUrl: `https://wiki.biligame.com/${slug}`,
      title,
      canonicalArticleUrl: `https://wiki.biligame.com/${slug}/${encodeURIComponent(title)}`,
    };
  }

  // 10) wiki.gg (*.wiki.gg/wiki/<T>)
  if (/^[a-z0-9-]+\.wiki\.gg$/.test(host)) {
    const rawTitle = pathname.startsWith('/wiki/')
      ? pathname.slice('/wiki/'.length)
      : /^\/index\.php$/i.test(pathname)
        ? (parsed.searchParams.get('title') ?? '')
        : '';
    const title = safeDecodeTitle(rawTitle);
    if (!title || SKIP_NAMESPACES_RE.test(title)) return null;
    return {
      siteKind: 'wikigg',
      apiBaseUrl: origin,
      title,
      canonicalArticleUrl: `${origin}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
    };
  }

  return null;
}

export function buildMediaWikiParseHtmlUrl(
  apiBaseUrl: string,
  title: string,
  variant?: string,
): string {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const variantParam = variant ? `&variant=${encodeURIComponent(variant)}` : '';
  return `${base}/api.php?action=parse&page=${encodeURIComponent(title)}&prop=text|sections|displaytitle&redirects=1${variantParam}&format=json&formatversion=2`;
}

export function buildMediaWikiRestPageUrl(apiBaseUrl: string, title: string): string {
  const base = apiBaseUrl.replace(/\/+$/, '');
  return `${base}/rest.php/v1/page/${encodeURIComponent(title)}`;
}

async function defaultFetchMediaWikiJson(
  url: string,
  signal?: AbortSignal,
  timeoutMs = FAST_LANE_TIMEOUT_MS,
  guard?: (u: string) => Promise<void>,
): Promise<MediaWikiFastLaneJsonResponse> {
  try {
    const res = await netFetch(
      url,
      {
        headers: {
          accept: 'application/json',
          'user-agent': RESEARCH_UA,
        },
        signal,
      },
      { timeoutMs, guard, ua: RESEARCH_UA },
    );
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const text = await readTextWithCap(res, FAST_LANE_MAX_BYTES, url);
    try {
      return { ok: true, status: res.status, json: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, status: res.status, error: 'non-json-response' };
    }
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

function parseActionParseHtmlResponse(
  json: unknown,
  fallbackTitle: string,
): { html: string; displayTitle: string; sections: MediaWikiSectionInfo[] } | null {
  if (!json || typeof json !== 'object') return null;
  const root = json as Record<string, unknown>;
  if (root.error) return null;
  const parse = root.parse;
  if (!parse || typeof parse !== 'object') return null;
  const rec = parse as Record<string, unknown>;

  let html = '';
  if (typeof rec.text === 'string') {
    html = rec.text;
  } else if (
    rec.text &&
    typeof rec.text === 'object' &&
    typeof (rec.text as Record<string, unknown>)['*'] === 'string'
  ) {
    html = (rec.text as Record<string, unknown>)['*'] as string;
  }
  if (!html.trim()) return null;

  const rawDisplay =
    typeof rec.displaytitle === 'string' && rec.displaytitle.trim()
      ? rec.displaytitle.replace(/<[^>]+>/g, '').trim()
      : typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim()
        : fallbackTitle;

  const sections: MediaWikiSectionInfo[] = [];
  if (Array.isArray(rec.sections)) {
    for (const s of rec.sections) {
      if (!s || typeof s !== 'object') continue;
      const item = s as Record<string, unknown>;
      const line = typeof item.line === 'string' ? item.line.replace(/<[^>]+>/g, '').trim() : '';
      if (!line) continue;
      const level = Number(item.toclevel ?? item.level ?? 2);
      sections.push({
        level: Number.isFinite(level) && level >= 1 ? Math.min(6, Math.trunc(level)) : 2,
        line,
        index: String(item.index ?? ''),
        ...(typeof item.anchor === 'string' ? { anchor: item.anchor } : {}),
      });
    }
  }

  return { html, displayTitle: rawDisplay, sections };
}

function parseRestWikitextResponse(
  json: unknown,
  fallbackTitle: string,
): { wikitext: string; displayTitle: string } | null {
  if (!json || typeof json !== 'object') return null;
  const rec = json as Record<string, unknown>;
  if (typeof rec.source !== 'string' || !rec.source.trim()) return null;
  const displayTitle =
    typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : fallbackTitle;
  return { wikitext: rec.source, displayTitle };
}

/**
 * Fetch clean structured MediaWiki content via L0 API fast lane.
 * Returns `null` when the URL is not a supported MediaWiki article or all API
 * endpoints fail (caller seamlessly falls through to L1 HTTP fetch).
 */
export async function fetchMediaWikiFastLane(
  rawUrl: string,
  opts: MediaWikiFastLaneOptions = {},
): Promise<MediaWikiFastLaneResult | null> {
  const target = detectMediaWikiTarget(rawUrl);
  if (!target) return null;

  const fetchJson: MediaWikiFastLaneFetcher =
    opts.fetchJson ??
    ((u, sig) =>
      defaultFetchMediaWikiJson(u, sig, opts.timeoutMs ?? FAST_LANE_TIMEOUT_MS, opts.guard));

  const tryParse = async (
    apiBase: string,
    via: 'mediawiki-parse' | 'mediawiki-mirror-parse',
  ): Promise<MediaWikiFastLaneResult | null> => {
    const apiUrl = buildMediaWikiParseHtmlUrl(apiBase, target.title, target.variant);
    if (opts.guard) {
      try {
        await opts.guard(apiUrl);
      } catch {
        return null;
      }
    }
    const res = await fetchJson(apiUrl, opts.signal);
    if (!res.ok || !res.json) return null;
    const parsed = parseActionParseHtmlResponse(res.json, target.title);
    if (!parsed) return null;
    const wrappedHtml = `<!doctype html><html><head><title>${escapeHtml(parsed.displayTitle)}</title></head><body><article id="mw-content-text" class="mw-parser-output"><h1>${escapeHtml(parsed.displayTitle)}</h1>${parsed.html}</article></body></html>`;
    return {
      target,
      format: 'html',
      content: wrappedHtml,
      displayTitle: parsed.displayTitle,
      sections: parsed.sections,
      finalUrl: target.canonicalArticleUrl,
      apiUrl,
      via,
    };
  };

  // 1) Primary `action=parse` on origin (unless origin is known to block parse, like zh.moegirl.org.cn)
  if (!target.parseBlockedOnOrigin) {
    const primary = await tryParse(target.apiBaseUrl, 'mediawiki-parse');
    if (primary) return primary;
  }

  // 2) Mirror `action=parse` (e.g. moegirl.uk for zh.moegirl.org.cn — returns server-evaluated HTML!)
  if (target.mirrorApiBaseUrl) {
    const mirror = await tryParse(target.mirrorApiBaseUrl, 'mediawiki-mirror-parse');
    if (mirror) return mirror;
  }

  // 3) Origin `rest.php/v1/page` fallback (works on zh.moegirl.org.cn when mirror is unreachable)
  const restUrl = buildMediaWikiRestPageUrl(target.apiBaseUrl, target.title);
  if (opts.guard) {
    try {
      await opts.guard(restUrl);
    } catch {
      return null;
    }
  }
  const restRes = await fetchJson(restUrl, opts.signal);
  if (restRes.ok && restRes.json) {
    const restParsed = parseRestWikitextResponse(restRes.json, target.title);
    if (restParsed) {
      return {
        target,
        format: 'wikitext',
        content: restParsed.wikitext,
        displayTitle: restParsed.displayTitle,
        sections: [],
        finalUrl: target.canonicalArticleUrl,
        apiUrl: restUrl,
        via: 'mediawiki-rest',
      };
    }
  }

  return null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
