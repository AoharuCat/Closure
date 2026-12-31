/**
 * Wiki site registry tests (Story 3.6 WP3 / design D8).
 *
 * Locks the two hardcoded presets (ids, protocol strategy, mirror flag — the
 * 2026-08-15 实探 facts the handlers branch on), the loadWikiSites override
 * seam reserved for WP10, and normalization behavior. Pure data — zero network.
 */
import { describe, expect, it } from 'vitest';
import {
  BWIKI_SUBSITES,
  DEFAULT_ENABLED_WIKI_PRESET_IDS,
  WIKI_SITE_PRESETS,
  loadWikiSites,
  makeBwikiSubSite,
  parseBwikiExplicitSiteId,
  resolveBwikiSubSitesForText,
  resolveConfiguredWikiSites,
  resolveEnabledWikiPresetIds,
  type WikiSite,
} from '@closure/media-research/research/wikiSites';

const PRESET_IDS = [
  'moegirl-cn',
  'moegirl-uk',
  'zhwiki',
  'enwiki',
  'wikidata',
  'prts',
  'bwiki',
  'fandom-zh',
] as const;

describe('WIKI_SITE_PRESETS (D8 + built-in encyclopedia presets)', () => {
  it('contains moegirl-cn, moegirl-uk, zhwiki, enwiki, wikidata, and fandom/game encyclopedia presets in priority order', () => {
    expect(WIKI_SITE_PRESETS.map((s) => s.id)).toEqual([...PRESET_IDS]);

    const official = WIKI_SITE_PRESETS[0];
    expect(official.name).toContain('官方');
    expect(official.apiBaseUrl).toBe('https://zh.moegirl.org.cn');
    expect(official.searchKind).toBe('opensearch'); // 官方 api.php query/parse 被拦 → 仅前缀
    expect(official.fulltextOnMirror).toBeUndefined();

    const mirror = WIKI_SITE_PRESETS[1];
    expect(mirror.apiBaseUrl).toBe('https://moegirl.uk');
    expect(mirror.searchKind).toBe('fulltext'); // 镜像 list=search 全文
    expect(mirror.fulltextOnMirror).toBe(true); // api.php parse 可用 → wiki_read 降级目标

    expect(WIKI_SITE_PRESETS.find((s) => s.id === 'zhwiki')?.apiBaseUrl).toBe(
      'https://zh.wikipedia.org/w',
    );
    expect(WIKI_SITE_PRESETS.find((s) => s.id === 'enwiki')?.apiBaseUrl).toBe(
      'https://en.wikipedia.org/w',
    );
    expect(WIKI_SITE_PRESETS.find((s) => s.id === 'wikidata')?.apiBaseUrl).toBe(
      'https://www.wikidata.org/w',
    );
    expect(WIKI_SITE_PRESETS.find((s) => s.id === 'prts')?.apiBaseUrl).toBe('https://prts.wiki');
    const bwiki = WIKI_SITE_PRESETS.find((s) => s.id === 'bwiki');
    expect(bwiki?.apiBaseUrl).toBe('https://wiki.biligame.com');
    expect(bwiki?.searchKind).toBe('fulltext');
    expect(bwiki?.fulltextOnMirror).toBe(true);
    expect(bwiki?.subSiteMode).toBe('bwiki');
    expect(WIKI_SITE_PRESETS.find((s) => s.id === 'fandom-zh')?.apiBaseUrl).toBe(
      'https://community.fandom.com/zh',
    );
  });

  it('preset base URLs carry no trailing slash (builders concatenate naively)', () => {
    for (const site of WIKI_SITE_PRESETS) {
      expect(site.apiBaseUrl.endsWith('/')).toBe(false);
    }
  });
});

describe('loadWikiSites', () => {
  it('returns FRESH copies — mutating the result cannot corrupt the presets', () => {
    const sites = loadWikiSites();
    sites.push({
      id: 'injected',
      name: 'x',
      apiBaseUrl: 'https://x.example.com',
      searchKind: 'fulltext',
    });
    expect(loadWikiSites()).toHaveLength(PRESET_IDS.length);
    expect(WIKI_SITE_PRESETS).toHaveLength(PRESET_IDS.length);
  });

  it('appends custom sites after the presets (WP10 seam, registry order = merge priority)', () => {
    const custom: WikiSite = {
      id: 'huiji-lotm',
      name: '诡秘之主灰机 Wiki',
      apiBaseUrl: 'https://lotm.huijiwiki.com',
      searchKind: 'fulltext',
      fulltextOnMirror: true,
    };
    const sites = loadWikiSites([custom]);
    expect(sites.map((s) => s.id)).toEqual([...PRESET_IDS, 'huiji-lotm']);
  });

  it('DROPS a custom site whose id collides with a preset (presets are read-only, D14)', () => {
    const impostor: WikiSite = {
      id: 'moegirl-cn',
      name: 'fake',
      apiBaseUrl: 'https://evil.example.com',
      searchKind: 'fulltext',
    };
    const prtsImpostor: WikiSite = {
      id: 'prts',
      name: 'fake-prts',
      apiBaseUrl: 'https://evil.example.com',
      searchKind: 'fulltext',
    };
    const sites = loadWikiSites([impostor, prtsImpostor]);
    expect(sites).toHaveLength(PRESET_IDS.length);
    expect(sites[0].apiBaseUrl).toBe('https://zh.moegirl.org.cn');
    expect(sites.find((s) => s.id === 'prts')?.apiBaseUrl).toBe('https://prts.wiki');
  });

  it('normalizes trailing slashes off override base URLs', () => {
    const sites = loadWikiSites([
      {
        id: 'fandom-test',
        name: 'Fandom',
        apiBaseUrl: 'https://test.fandom.com///',
        searchKind: 'opensearch',
      },
    ]);
    expect(sites[sites.length - 1].apiBaseUrl).toBe('https://test.fandom.com');
  });
});

describe('resolveConfiguredWikiSites (default public encyclopedias + user toggle overrides)', () => {
  it('enables moegirl-cn, moegirl-uk, zhwiki, enwiki, wikidata by default when untouched', () => {
    expect(DEFAULT_ENABLED_WIKI_PRESET_IDS).toEqual([
      'moegirl-cn',
      'moegirl-uk',
      'zhwiki',
      'enwiki',
      'wikidata',
    ]);
    expect([...resolveEnabledWikiPresetIds()]).toEqual([
      'moegirl-cn',
      'moegirl-uk',
      'zhwiki',
      'enwiki',
      'wikidata',
    ]);
    expect(resolveConfiguredWikiSites().map((s) => s.id)).toEqual([
      'moegirl-cn',
      'moegirl-uk',
      'zhwiki',
      'enwiki',
      'wikidata',
    ]);
  });

  it('respects user wiki-enable / wiki-disable toggles and custom MediaWiki sites strictly', () => {
    const custom: WikiSite = {
      id: 'huiji-lotm',
      name: '诡秘之主灰机 Wiki',
      apiBaseUrl: 'https://lotm.huijiwiki.com/',
      searchKind: 'fulltext',
      fulltextOnMirror: true,
    };
    const configured = resolveConfiguredWikiSites({
      disabledFreeEngines: ['bing-html', 'wiki-disable:enwiki', 'wiki-enable:prts'],
      wikiSitesOverrides: [custom],
    });
    expect(configured.map((s) => s.id)).toEqual([
      'moegirl-cn',
      'moegirl-uk',
      'zhwiki',
      'wikidata',
      'prts',
      'huiji-lotm',
    ]);
    expect(configured.at(-1)?.apiBaseUrl).toBe('https://lotm.huijiwiki.com');
  });
});

describe('Wave U2 P1-C: BWIKI per-game sub-wiki resolver', () => {
  const bwikiParent = WIKI_SITE_PRESETS.find((s) => s.id === 'bwiki')!;

  it('parses explicit bwiki:<slug> ids strictly and rejects path traversal or malformed slugs', () => {
    expect(parseBwikiExplicitSiteId('bwiki:umamusume')).toBe('umamusume');
    expect(parseBwikiExplicitSiteId('BWIKI:YS')).toBe('ys');
    expect(parseBwikiExplicitSiteId('bwiki:../etc')).toBeUndefined();
    expect(parseBwikiExplicitSiteId('bwiki:umamusume/api')).toBeUndefined();
    expect(parseBwikiExplicitSiteId('bwiki')).toBeUndefined();
    expect(parseBwikiExplicitSiteId('prts')).toBeUndefined();

    const sub = makeBwikiSubSite(bwikiParent, 'umamusume');
    expect(sub.id).toBe('bwiki:umamusume');
    expect(sub.apiBaseUrl).toBe('https://wiki.biligame.com/umamusume');
    expect(sub.searchKind).toBe('fulltext');
    expect(sub.fulltextOnMirror).toBe(true);
    expect(() => makeBwikiSubSite(bwikiParent, '../etc')).toThrow(RangeError);
    expect(() => makeBwikiSubSite(bwikiParent, 'umamusume/api')).toThrow(RangeError);
    expect(BWIKI_SUBSITES.length).toBeGreaterThanOrEqual(10);
  });

  it('routes known ACG/game queries to matching BWIKI sub-wikis and returns [] for unrelated topics (no blind /api.php 404)', () => {
    expect(resolveBwikiSubSitesForText(bwikiParent, '东海帝王 赛马娘').map((s) => s.id)).toContain(
      'bwiki:umamusume',
    );
    expect(resolveBwikiSubSitesForText(bwikiParent, '钟离').map((s) => s.id)).toContain('bwiki:ys');
    expect(resolveBwikiSubSitesForText(bwikiParent, '阿米娅').map((s) => s.id)).toContain(
      'bwiki:arknights',
    );
    expect(resolveBwikiSubSitesForText(bwikiParent, '完全无关的量子力学公式')).toEqual([]);
  });
});
