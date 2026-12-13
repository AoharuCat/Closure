/**
 * Wiki site registry (Story 3.6 WP3, R1 / design D8).
 *
 * A wiki site = one MediaWiki installation speaking the endpoints this story
 * probes (2026-08-15 本机实探, prd Background):
 *
 *   - `api.php?action=opensearch`  — title-prefix search (works on BOTH sites)
 *   - `api.php?action=query&list=search` — fulltext search (official BLOCKS it:
 *     action-notallowed; the mirror allows everything)
 *   - `api.php?action=parse&prop=wikitext` — page wikitext (official BLOCKS it;
 *     mirror allows it → serves as the wiki_read degradation path)
 *   - `rest.php/v1/page/{title}` — page wikitext + license (works on both;
 *     follows redirects by title)
 *
 * `searchKind` therefore encodes what `wiki_search` USES per site:
 * 'opensearch' = the official site can only do prefix search; 'fulltext' =
 * the mirror serves list=search (fulltext ⊇ prefix). `fulltextOnMirror` marks
 * api.php-wide availability (mirror-grade), which wiki_read consumes to pick
 * its degraded read path (`api.php?action=parse`).
 *
 * MediaWiki universality (R1): any site speaking the same protocol — PRTS
 * (prts.wiki), bwiki (wiki.biligame.com/<game>), Fandom, … — plugs in by
 * adding a registry entry. Custom user sites arrive via the WP10 settings page
 * (design D14 「预设只读+自定义增删」): they persist as `wikiSitesOverrides` in
 * the search-config sidecar and flow through the `loadWikiSites(overrides?)`
 * seam here (wikiHandlers resolves them per call, so a settings edit takes
 * effect on the next tool invocation without a restart).
 *
 * Pure data + pure functions — no electron, no network (table-testable).
 */

import { detectMediaWikiTarget } from './contentExtractors/mediaWikiFastLane';

/** How `wiki_search` queries this site (official api.php blocks fulltext). */
export type WikiSearchKind = 'opensearch' | 'fulltext';

/** Known multi-tenant MediaWiki farm root domains supported for dynamic subdomain discovery. */
export const DYNAMIC_WIKI_FARM_DOMAINS = [
  'miraheze.org',
  'fandom.com',
  'paradoxwikis.com',
  'huijiwiki.com',
  'wiki.gg',
] as const;

export interface WikiSite {
  /** Stable tool-param id (e.g. 'moegirl-cn'). */
  id: string;
  /** Human-readable name shown in tool outputs. */
  name: string;
  /** API base URL WITHOUT trailing slash — endpoints hang off the root (`/api.php`, `/rest.php`). */
  apiBaseUrl: string;
  searchKind: WikiSearchKind;
  /**
   * This site's api.php is fully accessible (mirror-grade). wiki_read uses it
   * to pick the degraded path: mirror-capable sites serve `api.php?action=parse`;
   * the official site (flag unset) does not (action-notallowed).
   */
  fulltextOnMirror?: boolean;
  /**
   * Multi-subsite wiki farm router (e.g. BWIKI serves independent MediaWiki instances
   * under `wiki.biligame.com/<game>/api.php` rather than a unified root `api.php`).
   */
  subSiteMode?: 'bwiki';
  /** Optional article URL path convention override (`wiki` → `/wiki/<T>`, `w-prefix` → `/w/<T>`, `root` → `/<T>`). */
  articlePathStyle?: 'wiki' | 'w-prefix' | 'root';
}

export interface BwikiSubSiteEntry {
  readonly slug: string;
  readonly label: string;
  readonly keywords: readonly string[];
}

/** Curated Bilibili Wiki (BWIKI) game sub-wikis routed from `https://wiki.biligame.com/<slug>`. */
export const BWIKI_SUBSITES: readonly BwikiSubSiteEntry[] = [
  {
    slug: 'umamusume',
    label: '赛马娘',
    keywords: [
      '赛马娘',
      '马娘',
      '东海帝王',
      '东海帝皇',
      '目白麦昆',
      '鲁道夫象征',
      '特别周',
      '无声铃鹿',
      '黄金船',
      '小栗帽',
      '米浴',
      '特雷森',
      'umamusume',
      'teio',
    ],
  },
  {
    slug: 'ys',
    label: '原神',
    keywords: [
      '原神',
      '提瓦特',
      '钟离',
      '雷电将军',
      '纳西妲',
      '芙宁娜',
      '温迪',
      '蒙德',
      '璃月',
      '稻妻',
      '须弥',
      '枫丹',
      '纳塔',
      'genshin',
    ],
  },
  {
    slug: 'sr',
    label: '崩坏：星穹铁道',
    keywords: [
      '星穹铁道',
      '崩铁',
      '星铁',
      '开拓者',
      '流萤',
      '黄泉',
      '砂金',
      '卡芙卡',
      '丹恒',
      '三月七',
      'star rail',
      'hsr',
    ],
  },
  {
    slug: 'zzz',
    label: '绝区零',
    keywords: ['绝区零', '绳匠', '安比', '星见雅', '艾莲', '朱鸢', '空洞', 'zenless'],
  },
  {
    slug: 'ba',
    label: '蔚蓝档案',
    keywords: [
      '蔚蓝档案',
      '碧蓝档案',
      '基沃托斯',
      '阿拜多斯',
      '星野',
      '白子',
      '爱丽丝',
      '阿露',
      '未花',
      'blue archive',
    ],
  },
  {
    slug: 'fgo',
    label: 'Fate/Grand Order',
    keywords: [
      'fgo',
      'fate',
      '型月',
      '迦勒底',
      '从者',
      '英灵',
      '阿尔托莉雅',
      '玛修',
      '吉尔伽美什',
      '莫德雷德',
      '圣杯',
    ],
  },
  {
    slug: 'arknights',
    label: '明日方舟',
    keywords: ['明日方舟', '罗德岛', '阿米娅', '凯尔希', '干员', '泰拉', 'arknights'],
  },
  {
    slug: 'blhx',
    label: '碧蓝航线',
    keywords: ['碧蓝航线', '港区', '舰娘', '贝尔法斯特', '赤城', '加贺', 'azur lane'],
  },
  {
    slug: 'mc',
    label: '鸣潮',
    keywords: ['鸣潮', '漂泊者', '今汐', '长离', '椿', '守岸人', '瑝珑', 'wuthering'],
  },
  {
    slug: 'bh3',
    label: '崩坏3',
    keywords: ['崩坏3', '崩坏三', '琪亚娜', '芽衣', '布洛妮娅', '爱莉希雅', '女武神', 'honkai'],
  },
  {
    slug: 'pcr',
    label: '公主连结',
    keywords: ['公主连结', '佩可', '可可萝', '凯露', '兰德索尔', 'priconne'],
  },
  {
    slug: 'yys',
    label: '阴阳师',
    keywords: ['阴阳师', '式神', '平安京', '大天狗', '茨木童子', '酒吞童子', '不知火'],
  },
];

const BWIKI_SUBSITE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** Parse an explicit `bwiki:<slug>` site parameter; returns undefined if invalid or non-bwiki. */
export function parseBwikiExplicitSiteId(siteId: string | undefined): string | undefined {
  if (!siteId || siteId.slice(0, 6).toLowerCase() !== 'bwiki:') return undefined;
  const slug = siteId.slice(6).trim().toLowerCase();
  return BWIKI_SUBSITE_SLUG_RE.test(slug) ? slug : undefined;
}

/** Construct a concrete MediaWiki `WikiSite` targeting `https://wiki.biligame.com/<slug>`. */
export function makeBwikiSubSite(parent: WikiSite, slug: string): WikiSite {
  const safeSlug = slug.trim().toLowerCase();
  if (!BWIKI_SUBSITE_SLUG_RE.test(safeSlug)) {
    throw new RangeError(`Invalid BWIKI sub-site slug: ${JSON.stringify(slug)}`);
  }
  const known = BWIKI_SUBSITES.find((entry) => entry.slug === safeSlug);
  const root = parent.apiBaseUrl.replace(/\/+$/, '');
  return {
    id: `bwiki:${safeSlug}`,
    name: known ? `${parent.name} · ${known.label}` : `${parent.name} · ${safeSlug}`,
    apiBaseUrl: `${root}/${safeSlug}`,
    searchKind: 'fulltext',
    fulltextOnMirror: true,
  };
}

/**
 * Route a query/title to matching BWIKI game sub-wikis (at most `maxMatches`, default 2)
 * so BWIKI never fires doomed requests to a single unrelated game sub-wiki or non-existent root `/api.php`.
 */
export function resolveBwikiSubSitesForText(
  parent: WikiSite,
  text: string,
  maxMatches = 2,
): WikiSite[] {
  const lower = text.trim().toLowerCase();
  if (!lower) return [];
  const scored: Array<{ entry: BwikiSubSiteEntry; score: number }> = [];
  for (const entry of BWIKI_SUBSITES) {
    let score = 0;
    for (const kw of entry.keywords) {
      if (lower.includes(kw.toLowerCase())) {
        score += kw.length;
      }
    }
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxMatches).map(({ entry }) => makeBwikiSubSite(parent, entry.slug));
}

/**
 * Hardcoded presets (D8). Registry ORDER is merge priority for wiki_search
 * 'auto' dedup (official first) and fallback order for wiki_read degradation.
 */
export const WIKI_SITE_PRESETS: readonly WikiSite[] = [
  {
    id: 'moegirl-cn',
    name: '萌娘百科（官方站）',
    apiBaseUrl: 'https://zh.moegirl.org.cn',
    // 官方站 api.php query/parse 被拦（action-notallowed，2026-08-15 实探）——仅前缀搜索。
    searchKind: 'opensearch',
  },
  {
    id: 'moegirl-uk',
    name: '萌娘百科（镜像站）',
    apiBaseUrl: 'https://moegirl.uk',
    // 镜像站 api.php 全通（list=search 全文 + parse + rest.php）；Cloudflare 拦
    // Special:Export（勿用）。api.php 不拦。
    searchKind: 'fulltext',
    fulltextOnMirror: true,
  },
  {
    id: 'zhwiki',
    name: '维基百科（中文）',
    apiBaseUrl: 'https://zh.wikipedia.org/w',
    searchKind: 'fulltext',
    fulltextOnMirror: true,
  },
  {
    id: 'enwiki',
    name: 'Wikipedia（英文）',
    apiBaseUrl: 'https://en.wikipedia.org/w',
    searchKind: 'fulltext',
    fulltextOnMirror: true,
  },
  {
    id: 'wikidata',
    name: '维基数据（Wikidata）',
    apiBaseUrl: 'https://www.wikidata.org/w',
    searchKind: 'opensearch',
    fulltextOnMirror: true,
  },
  {
    id: 'prts',
    name: 'PRTS（明日方舟 Wiki）',
    apiBaseUrl: 'https://prts.wiki',
    searchKind: 'fulltext',
    fulltextOnMirror: true,
    articlePathStyle: 'w-prefix',
  },
  {
    id: 'bwiki',
    name: 'Bilibili Wiki（BWIKI）',
    apiBaseUrl: 'https://wiki.biligame.com',
    searchKind: 'fulltext',
    fulltextOnMirror: true,
    subSiteMode: 'bwiki',
  },
  {
    id: 'fandom-zh',
    name: 'Fandom 社区百科（中文）',
    apiBaseUrl: 'https://community.fandom.com/zh',
    searchKind: 'fulltext',
    fulltextOnMirror: true,
    articlePathStyle: 'wiki',
  },
];

/**
 * Construct the human-facing article URL for a MediaWiki hit.
 * Fixes the `/w/<title>` 404 bug for sites whose `apiBaseUrl` ends with `/w`
 * (Wikipedia, Wikidata, Miraheze) by mapping `/w` → `/wiki/<title>`.
 */
export function buildWikiArticleUrl(site: WikiSite, title: string): string {
  const base = site.apiBaseUrl.replace(/\/+$/, '');
  const encoded = encodeURIComponent(title);
  if (site.articlePathStyle === 'w-prefix') {
    return `${base}/w/${encoded}`;
  }
  if (site.articlePathStyle === 'wiki') {
    const root = base.endsWith('/w') ? base.slice(0, -2) : base;
    return `${root}/wiki/${encoded}`;
  }
  if (base.endsWith('/w')) {
    return `${base.slice(0, -2)}/wiki/${encoded}`;
  }
  try {
    const host = new URL(base).hostname.toLowerCase();
    if (
      host.endsWith('.fandom.com') ||
      host.endsWith('.huijiwiki.com') ||
      host.endsWith('.wiki.gg')
    ) {
      return `${base}/wiki/${encoded}`;
    }
  } catch {
    // Fall back to root concatenation
  }
  return `${base}/${encoded}`;
}

/** Language affinity of a wiki site for mixed CJK/English query auto-splitting. */
export function resolveWikiSiteLanguage(site: WikiSite): 'cjk' | 'latin' | 'both' {
  const id = site.id.toLowerCase();
  if (
    id === 'moegirl-cn' ||
    id === 'moegirl-uk' ||
    id === 'zhwiki' ||
    id === 'prts' ||
    id === 'bwiki' ||
    id.startsWith('bwiki:') ||
    id === 'fandom-zh' ||
    id.startsWith('huiji:')
  ) {
    return 'cjk';
  }
  if (
    id === 'enwiki' ||
    id.startsWith('miraheze:') ||
    id.startsWith('paradox:') ||
    id.startsWith('wikigg:')
  ) {
    return 'latin';
  }
  try {
    const host = new URL(site.apiBaseUrl).hostname.toLowerCase();
    if (host.endsWith('.huijiwiki.com') || host.includes('moegirl') || host === 'zh.wikipedia.org')
      return 'cjk';
    if (
      host === 'en.wikipedia.org' ||
      host.endsWith('.miraheze.org') ||
      host.endsWith('.paradoxwikis.com') ||
      host.endsWith('.wiki.gg')
    ) {
      return 'latin';
    }
  } catch {
    // ignore
  }
  return 'both';
}

/**
 * Parse an arbitrary MediaWiki article URL (or discovered wiki-farm URL from
 * Miraheze / Fandom / Paradox / Huiji / wiki.gg / custom MediaWiki) into a
 * concrete dynamic `WikiSite` + decoded title.
 */
export function parseMediaWikiUrlToSite(rawUrl: string): { site: WikiSite; title: string } | null {
  const detected = detectMediaWikiTarget(rawUrl);
  if (detected) {
    let hostLabel: string = detected.siteKind;
    try {
      hostLabel = new URL(detected.apiBaseUrl).hostname.toLowerCase();
    } catch {
      // ignore
    }
    const articlePathStyle: WikiSite['articlePathStyle'] =
      detected.siteKind === 'prts'
        ? 'w-prefix'
        : detected.siteKind === 'wikipedia' ||
            detected.siteKind === 'wikidata' ||
            detected.siteKind === 'miraheze' ||
            detected.siteKind === 'fandom' ||
            detected.siteKind === 'huiji' ||
            detected.siteKind === 'wikigg'
          ? 'wiki'
          : 'root';
    return {
      site: {
        id: `${detected.siteKind}:${hostLabel}`,
        name: hostLabel,
        apiBaseUrl: detected.apiBaseUrl.replace(/\/+$/, ''),
        searchKind: detected.parseBlockedOnOrigin ? 'opensearch' : 'fulltext',
        fulltextOnMirror: !detected.parseBlockedOnOrigin,
        articlePathStyle,
      },
      title: detected.title,
    };
  }

  // Generic MediaWiki URL fallback: `https://<host>/wiki/<title>`
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.pathname.startsWith('/wiki/')) return null;
    const rawTitle = parsed.pathname.slice('/wiki/'.length).replace(/\/+$/, '');
    if (!rawTitle) return null;
    let title = rawTitle;
    try {
      title = decodeURIComponent(rawTitle);
    } catch {
      title = rawTitle;
    }
    title = title.replace(/_/g, ' ').trim();
    if (!title) return null;
    const host = parsed.hostname.toLowerCase();
    return {
      site: {
        id: `mediawiki:${host}`,
        name: host,
        apiBaseUrl: parsed.origin,
        searchKind: 'fulltext',
        fulltextOnMirror: true,
        articlePathStyle: 'wiki',
      },
      title,
    };
  } catch {
    return null;
  }
}

/** Extract unique dynamic `WikiSite` entries from web-search URLs belonging to known wiki farms. */
export function extractDynamicWikiSitesFromUrls(urls: readonly string[], maxSites = 2): WikiSite[] {
  const sites: WikiSite[] = [];
  const seenApiBases = new Set<string>();
  for (const rawUrl of urls) {
    if (sites.length >= maxSites) break;
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      const isFarm = DYNAMIC_WIKI_FARM_DOMAINS.some(
        (domain) => host === domain || host.endsWith(`.${domain}`),
      );
      if (!isFarm) continue;
      if (
        host === 'community.fandom.com' ||
        host === 'www.fandom.com' ||
        host === 'meta.miraheze.org'
      )
        continue;
    } catch {
      continue;
    }
    const parsed = parseMediaWikiUrlToSite(rawUrl);
    if (!parsed) continue;
    const key = parsed.site.apiBaseUrl.toLowerCase();
    if (seenApiBases.has(key)) continue;
    seenApiBases.add(key);
    sites.push(parsed.site);
  }
  return sites;
}

export const DEFAULT_ENABLED_WIKI_PRESET_IDS = [
  'moegirl-cn',
  'moegirl-uk',
  'zhwiki',
  'enwiki',
  'wikidata',
] as const;

export const WIKI_PRESET_ENABLE_PREFIX = 'wiki-enable:';
export const WIKI_PRESET_DISABLE_PREFIX = 'wiki-disable:';

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Compute which built-in preset IDs are enabled given persisted toggle tokens
 * (`wiki-enable:<id>` / `wiki-disable:<id>`) and optional `wikiSitesOverrides`.
 * When untouched, defaults to safe public encyclopedias:
 * `moegirl-cn`, `moegirl-uk`, `zhwiki`, `enwiki`, `wikidata`.
 */
export function resolveEnabledWikiPresetIds(
  disabledFreeEngines?: readonly string[],
  overrides?: readonly WikiSite[],
): Set<string> {
  const presetIds = new Set(WIKI_SITE_PRESETS.map((s) => s.id));
  const explicitEnabled = new Set<string>();
  const explicitDisabled = new Set<string>();

  for (const raw of disabledFreeEngines ?? []) {
    if (typeof raw !== 'string') continue;
    const token = raw.trim();
    if (token.startsWith(WIKI_PRESET_ENABLE_PREFIX)) {
      const id = token.slice(WIKI_PRESET_ENABLE_PREFIX.length).trim();
      if (presetIds.has(id)) {
        explicitEnabled.add(id);
        explicitDisabled.delete(id);
      }
    } else if (token.startsWith(WIKI_PRESET_DISABLE_PREFIX)) {
      const id = token.slice(WIKI_PRESET_DISABLE_PREFIX.length).trim();
      if (presetIds.has(id)) {
        explicitDisabled.add(id);
        explicitEnabled.delete(id);
      }
    }
  }

  for (const override of overrides ?? []) {
    if (
      override &&
      typeof override.id === 'string' &&
      presetIds.has(override.id) &&
      !explicitDisabled.has(override.id)
    ) {
      explicitEnabled.add(override.id);
    }
  }

  const defaultSet = new Set<string>(DEFAULT_ENABLED_WIKI_PRESET_IDS);
  const enabled = new Set<string>();
  for (const preset of WIKI_SITE_PRESETS) {
    if (explicitDisabled.has(preset.id)) continue;
    if (explicitEnabled.has(preset.id) || defaultSet.has(preset.id)) {
      enabled.add(preset.id);
    }
  }
  return enabled;
}

/**
 * Resolve runtime-active wiki sites from persisted search configuration:
 * enabled built-in presets (in canonical priority order, read-only URLs) plus
 * user-added custom MediaWiki sites.
 */
export function resolveConfiguredWikiSites(config?: {
  wikiSitesOverrides?: readonly WikiSite[];
  disabledFreeEngines?: readonly string[];
}): WikiSite[] {
  const overrides = config?.wikiSitesOverrides;
  const enabledPresetIds = resolveEnabledWikiPresetIds(config?.disabledFreeEngines, overrides);
  const presetIds = new Set(WIKI_SITE_PRESETS.map((s) => s.id));
  const sites: WikiSite[] = WIKI_SITE_PRESETS.filter((s) => enabledPresetIds.has(s.id)).map(
    (s) => ({ ...s, apiBaseUrl: normalizeBaseUrl(s.apiBaseUrl) }),
  );
  if (!overrides) return sites;
  const seen = new Set<string>(presetIds);
  for (const override of overrides) {
    if (!override || typeof override.id !== 'string' || seen.has(override.id)) continue;
    seen.add(override.id);
    sites.push({ ...override, apiBaseUrl: normalizeBaseUrl(override.apiBaseUrl) });
  }
  return sites;
}

/**
 * Resolve the active site list: presets (read-only, D14) plus caller-supplied
 * custom sites. A custom site whose id collides with a preset is DROPPED —
 * presets are read-only by design; the WP10 settings surface enforces this
 * before persisting, this is the last-line guard. Base URLs are normalized
 * (trailing slashes stripped) so URL builders can concatenate naively.
 */
export function loadWikiSites(overrides?: readonly WikiSite[]): WikiSite[] {
  const sites: WikiSite[] = WIKI_SITE_PRESETS.map((s) => ({
    ...s,
    apiBaseUrl: normalizeBaseUrl(s.apiBaseUrl),
  }));
  if (!overrides) return sites;
  const ids = new Set(sites.map((s) => s.id));
  for (const override of overrides) {
    if (!override || typeof override.id !== 'string' || ids.has(override.id)) continue;
    ids.add(override.id);
    sites.push({ ...override, apiBaseUrl: normalizeBaseUrl(override.apiBaseUrl) });
  }
  return sites;
}
