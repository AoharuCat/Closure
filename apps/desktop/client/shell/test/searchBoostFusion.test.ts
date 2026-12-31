/**
 * SearchBoost fusion algorithm tests (10-11 pools child).
 *
 * Locks the upstream-ported pure layer (vendor/search-boost v0.2.4 @ a218d8a5):
 * query preprocessing (site:/-site:/OR/quoted-phrase), URL identity vs display
 * URL, consensus scoring (family retention + aliases), merge provenance,
 * ranking presets, diversity selection, and the fusedSearch orchestration over
 * a mock runOne (zero network).
 */
import { describe, expect, it } from 'vitest';

import {
  collapseSpace,
  domainMatches,
  domainSearchQuery,
  ENGINE_POOLS,
  estimateComplexity,
  fusedSearch,
  hostOf,
  matchesDomains,
  mergeFusedCandidates,
  normalizeDomains,
  normalizeSearchHit,
  normalizeUrl,
  parseDate,
  preprocessQuery,
  queryTerms,
  rankFusedRows,
  resultKey,
  scoreEvidence,
  SCORE_CONFIG,
  SCORE_VERSION,
  selectDiverse,
  SHARED_RANKING_WEIGHTS,
  resolveEffectiveWeights,
  type MergedInput,
  type ProviderHit,
} from '@closure/media-research/research/searchBoostFusion';

// ── results.js ports ──

describe('normalizeUrl (dedup identity, separate from display URL)', () => {
  it('lowercases host, strips www/fragment/trailing slash, preserves path+query case', () => {
    expect(normalizeUrl('https://WWW.Example.com/Path/To/Page/')).toBe(
      'https://example.com/Path/To/Page',
    );
    expect(normalizeUrl('https://example.com/a#section')).toBe('https://example.com/a');
    // GitHub raw / S3 keys stay valid — path case preserved
    expect(normalizeUrl('https://raw.githubusercontent.com/Org/Repo/main/File.MD')).toBe(
      'https://raw.githubusercontent.com/Org/Repo/main/File.MD',
    );
  });

  it('strips tracking params, keeps meaningful ones', () => {
    expect(normalizeUrl('https://example.com/a?utm_source=x&id=3&fbclid=y')).toBe(
      'https://example.com/a?id=3',
    );
    expect(normalizeUrl('https://example.com/a?ref=v2&id=1')).toBe(
      'https://example.com/a?ref=v2&id=1',
    );
  });

  it('keeps the port, dedupes http-vs-https distinctly', () => {
    expect(normalizeUrl('https://example.com:8443/x')).toBe('https://example.com:8443/x');
    expect(normalizeUrl('http://example.com/x')).not.toBe(normalizeUrl('https://example.com/x'));
  });

  it('display URL (first-seen citation) is NOT the dedup key — identity and citation stay separate', () => {
    const firstSeen = 'https://www.Example.com/Page/?utm_source=share#top';
    expect(normalizeUrl(firstSeen)).toBe('https://example.com/Page');
    // The shipped hit URL keeps the original form (fragment stripped only by displayUrl)
  });
});

describe('hostOf / parseDate / domain filters', () => {
  it('hostOf strips www and lowercases', () => {
    expect(hostOf('https://WWW.CN.EXAMPLE.com/a')).toBe('cn.example.com');
  });

  it('parseDate handles CJK / English / ISO forms', () => {
    expect(parseDate('2026年10月1日')).toBe('2026-10-01');
    expect(parseDate('October 5, 2026')).toBe('2026-10-05');
    expect(parseDate('2026-10-11T12:00:00Z')).toBe('2026-10-11');
    expect(parseDate('no date here')).toBeNull();
  });

  it('normalizeDomains host-normalizes and dedupes; matchesDomains includes/excludes with subdomains', () => {
    expect(normalizeDomains(['github.com', 'https://github.com/org', 'www.npmjs.com'])).toEqual([
      'github.com',
      'npmjs.com',
    ]);
    expect(matchesDomains('https://docs.github.com/x', ['github.com'], [])).toBe(true);
    expect(matchesDomains('https://github.com/x', [], ['github.com'])).toBe(false);
    expect(matchesDomains('https://other.com/x', ['github.com'], [])).toBe(false);
    // x/twitter alias folding
    expect(matchesDomains('https://mobile.twitter.com/user', ['x.com'], [])).toBe(true);
    expect(domainMatches('sub.example.com', 'example.com')).toBe(true);
  });
});

describe('normalizeSearchHit + resultKey', () => {
  it('normalizes shape, rejects non-http(s), derives web kind', () => {
    const hit = normalizeSearchHit({ title: '', url: 'https://example.com/a', snippet: 's' });
    expect(hit?.title).toBe('https://example.com/a'); // falsy title → URL
    expect(hit?.kind).toBe('web');
    expect(normalizeSearchHit({ title: 'x', url: 'ftp://example.com/a' })).toBeNull();
    expect(normalizeSearchHit({ title: 'x', url: 'not a url' })).toBeNull();
  });

  it('X post URLs share one identity across aliases and author-less forms', () => {
    expect(resultKey({ url: 'https://x.com/user/status/123' })).toBe('x:post:123');
    expect(resultKey({ url: 'https://twitter.com/i/web/status/123' })).toBe('x:post:123');
    expect(resultKey({ url: 'https://example.com/a#x' })).toBe(
      normalizeUrl('https://example.com/a#x'),
    );
  });
});

// ── scoring.js ports ──

describe('scoreEvidence (consensus-v2.1)', () => {
  const w = { bing: 1, ddg: 1, yahoo: 1, 'exa-free': 1, anysearch: 1 };

  it('single engine: evidence = weight × kappa/(kappa+rank-1)', () => {
    const r = scoreEvidence([{ engine: 'bing', rank: 1 }], w);
    expect(r.bestIndividual).toBeCloseTo(1.0, 10);
    expect(r.consensusBoost).toBe(0);
    expect(r.evidenceScore).toBeCloseTo(1.0, 10);
  });

  it('two INDEPENDENT engines voting: consensus boost strictly increases the score', () => {
    const one = scoreEvidence([{ engine: 'bing', rank: 1 }], w);
    const two = scoreEvidence(
      [
        { engine: 'bing', rank: 1 },
        { engine: 'exa-free', rank: 2 },
      ],
      w,
    );
    expect(two.evidenceScore).toBeGreaterThan(one.evidenceScore);
    expect(two.votingEngines).toEqual(['bing', 'exa-free']);
  });

  it('same-FAMILY duplicate votes are retention-discounted (bing/ddg/yahoo all Bing-sourced)', () => {
    const independent = scoreEvidence(
      [
        { engine: 'bing', rank: 1 },
        { engine: 'exa-free', rank: 1 },
      ],
      w,
    );
    const familyDup = scoreEvidence(
      [
        { engine: 'bing', rank: 1 },
        { engine: 'ddg', rank: 1 },
        { engine: 'yahoo', rank: 1 },
      ],
      w,
    );
    // bing+ddg+yahoo collapse toward the single-vote value under 0.25 retention
    expect(familyDup.evidenceScore).toBeLessThan(independent.evidenceScore);
    expect(familyDup.groupEvidence.bing).toEqual({ max: 1, retention: 0.25 });
  });

  it('keeps the min rank per engine; aliases fold (anysearch-anonymous → anysearch)', () => {
    const r = scoreEvidence(
      [
        { engine: 'anysearch-anonymous', rank: 3 },
        { engine: 'anysearch-anonymous', rank: 1 },
      ],
      { ...w, 'anysearch-anonymous': 1, anysearch: 1 },
    );
    expect(r.engineRanks).toEqual({ anysearch: 1 });
  });

  it('compat engines (baidu/searxng/bocha) score with neutral weights; bocha lands in the bing family', () => {
    const r = scoreEvidence([{ engine: 'bocha', rank: 1 }], { bocha: 1 });
    expect(r.evidenceScore).toBeCloseTo(1, 10);
    expect(SCORE_CONFIG.families.bocha).toBe('bing');
    expect(SCORE_CONFIG.families['searxng-local']).toBe('searxng');
  });

  it('throws on missing weights / bad observations (upstream contract)', () => {
    expect(() => scoreEvidence([{ engine: 'nope', rank: 1 }], w)).toThrow(RangeError);
    expect(() => scoreEvidence([{ engine: 'bing', rank: 0 }], w)).toThrow(TypeError);
  });
});

// ── routing.js ports ──

describe('engine pools + weight tables', () => {
  it('upstream pools verbatim: free five, api four, hybrid union', () => {
    expect(ENGINE_POOLS.free).toEqual(['bing', 'ddg', 'yahoo', 'exa-free', 'anysearch']);
    expect(ENGINE_POOLS.api).toEqual(['tavily', 'brave', 'exa', 'anysearch']);
    expect(ENGINE_POOLS.hybrid).toEqual([
      'bing',
      'ddg',
      'yahoo',
      'exa-free',
      'anysearch',
      'tavily',
      'brave',
      'exa',
    ]);
  });

  it('upstream weight values preserved verbatim (re-vendor drift guard)', () => {
    expect(SHARED_RANKING_WEIGHTS.balanced.bing).toBe(0.9572312859948126);
    expect(SHARED_RANKING_WEIGHTS.research.exa).toBe(1.1456337201776512);
    expect(SHARED_RANKING_WEIGHTS.fresh.brave).toBe(1.12515196525981);
  });

  it('compat engines have neutral 1.0 priors in every preset', () => {
    for (const ranking of ['balanced', 'research', 'fresh'] as const) {
      expect(SHARED_RANKING_WEIGHTS[ranking].baidu).toBe(1);
      expect(SHARED_RANKING_WEIGHTS[ranking].searxng).toBe(1);
      expect(SHARED_RANKING_WEIGHTS[ranking]['searxng-local']).toBe(1);
      expect(SHARED_RANKING_WEIGHTS[ranking].bocha).toBe(1);
    }
  });

  it('resolveEffectiveWeights: explicit override wins, presets fill, unknown engines neutral', () => {
    const w = resolveEffectiveWeights(['bing', 'exa-free', 'baidu'], 'research', { bing: 0.5 });
    expect(w.bing).toBe(0.5);
    expect(w['exa-free']).toBe(SHARED_RANKING_WEIGHTS.research['exa-free']);
    expect(w.baidu).toBe(1);
  });
});

// ── fusion.js ports ──

describe('preprocessQuery (site/-site/OR/quotes preserved per design)', () => {
  it('site:/-site: become domain filters; OR splits variants; cleaned = first part', () => {
    const p = preprocessQuery('closure OR orison site:github.com -site:twitter.com');
    expect(p.includeDomains).toEqual(['github.com']);
    expect(p.excludeDomains).toEqual(['twitter.com']);
    expect(p.alternatives).toEqual(['orison']);
    expect(p.cleaned).toBe('closure');
    expect(p.source).toBe('closure OR orison'); // original minus site: tokens
  });

  it('quoted phrases keep site:/OR as literal text', () => {
    const p = preprocessQuery('"site:github.com OR closure"');
    expect(p.includeDomains).toEqual([]);
    expect(p.alternatives).toEqual([]);
    expect(p.cleaned).toBe('"site:github.com OR closure"');
  });

  it('duplicate filters and duplicate alternatives dedupe; alternatives equal to cleaned drop out', () => {
    const p = preprocessQuery('a OR a OR b site:x.com site:x.com');
    expect(p.includeDomains).toEqual(['x.com']);
    expect(p.alternatives).toEqual(['b']); // 'a' === cleaned → not an alternative
  });

  it('CJK queries: estimateComplexity via term count; research signals → complex', () => {
    expect(estimateComplexity('明日方舟')).toBe('medium'); // 3 CJK bigrams
    expect(estimateComplexity('closure')).toBe('simple');
    expect(estimateComplexity('compare closure vs orison')).toBe('complex'); // RESEARCH_SIGNALS
    expect(queryTerms('明日方舟阿米娅')).toEqual(['明日', '日方', '方舟', '舟阿', '阿米', '米娅']);
  });

  it('domainSearchQuery prepends site: with the first include domain; explicit site: wins', () => {
    expect(domainSearchQuery('closure', ['github.com', 'gitlab.com'])).toBe(
      'site:github.com closure',
    );
    expect(domainSearchQuery('site:gitlab.com closure', ['github.com'])).toBe(
      'site:gitlab.com closure',
    );
    expect(domainSearchQuery('closure', [])).toBe('closure');
  });
});

describe('mergeFusedCandidates + rankFusedRows', () => {
  function row(
    url: string,
    engine: string,
    rank: number,
    snippet = '',
    published: string | null = null,
  ): MergedInput {
    return {
      title: `t-${url}`,
      url,
      domain: hostOf(url),
      snippet,
      kind: 'web',
      published,
      engines: [engine],
      engineRanks: { [engine]: rank },
      provenance: [{ engine, rank, variant: 'q', url, title: `t-${url}`, snippet, published }],
    };
  }

  it('merges cross-engine observations of one URL: min ranks, all provenance, snippet fill-in', () => {
    const merged = mergeFusedCandidates(
      [
        row('https://a.com/x', 'bing', 1),
        row('https://a.com/x', 'exa-free', 3, 'exa 摘要'),
        row('https://b.com/y', 'ddg', 1),
      ],
      'a.com x',
    );
    expect(merged.length).toBe(2);
    const a = merged.find((m) => m.url === 'https://a.com/x')!;
    expect(a.engineRanks).toEqual({ bing: 1, 'exa-free': 3 });
    expect(a.engines).toEqual(['bing', 'exa-free']);
    expect(a.provenance.length).toBe(2);
    expect(a.snippet).toBe('exa 摘要'); // prior (higher-affinity, empty snippet) filled from the duplicate
  });

  it('conflicting dates → dateStatus conflicting + published null (NOT first-wins)', () => {
    const merged = mergeFusedCandidates(
      [
        row('https://a.com/x', 'bing', 1, '', '2026-01-01'),
        row('https://a.com/x', 'exa-free', 2, '', '2026-02-02'),
      ],
      'x',
    );
    expect(merged[0]?.dateStatus).toBe('conflicting');
    expect(merged[0]?.published).toBeNull();
  });

  it('rankFusedRows: consensus outranks single vote; lexical bonus soft; unknown dates neutral', () => {
    const merged = mergeFusedCandidates(
      [
        row('https://a.com/x', 'bing', 1),
        row('https://a.com/x', 'ddg', 1),
        row('https://b.com/y', 'yahoo', 1),
      ],
      'x',
    );
    const ranked = rankFusedRows(merged, 'x', null, { bing: 1, ddg: 1, yahoo: 1 });
    expect(ranked[0]?.url).toBe('https://a.com/x');
    expect(ranked[0]!.evidenceScore).toBeGreaterThan(ranked[1]!.evidenceScore);
    expect(ranked[0]!.metadataDelta).toBeGreaterThanOrEqual(-SCORE_CONFIG.metadataClip);
    expect(ranked.every((r) => r.scoreVersion === SCORE_VERSION)).toBe(true);
  });
});

describe('selectDiverse', () => {
  const mk = (url: string, score: number) => ({
    url,
    title: url,
    domain: hostOf(url),
    snippet: '',
    kind: 'web' as const,
    published: null,
    engines: [],
    engineRanks: {},
    provenance: [],
    score,
    dateStatus: 'unknown' as const,
  });

  it('caps sparse-domain rows at 2 unless the query is single-site', () => {
    const rows = [
      mk('https://same.com/1', 5),
      mk('https://same.com/2', 4),
      mk('https://same.com/3', 3),
      mk('https://other.com/1', 2),
    ];
    const single = selectDiverse(rows, { limit: 4, includeDomains: ['same.com'] });
    expect(single.results.length).toBe(4); // waived for single-site
    const multi = selectDiverse(rows, { limit: 4 });
    expect(multi.results.filter((r) => r.domain === 'same.com').length).toBe(2);
  });

  it('penalizes redundant near-duplicates via shingle similarity', () => {
    const longA =
      'closure writing tool for novel authors with many features and deep narrative control systems';
    const mkTitled = (url: string, score: number, snippet: string) => ({
      ...mk(url, score),
      title: 'doc',
      snippet,
    });
    const rows = [
      mkTitled('https://a.com/x', 5, longA),
      // identical text (case-folded) → similarity 1 → 4.9 − 0.15 = 4.75
      mkTitled('https://b.com/y', 4.9, longA.replace('closure', 'Closure')),
      // unrelated text, slightly lower raw score but zero redundancy → picked second
      mkTitled(
        'https://c.com/z',
        4.8,
        'completely different content about cooking recipes and pasta making',
      ),
    ];
    const out = selectDiverse(rows, { limit: 3 });
    expect(out.results.map((r) => r.url)).toEqual([
      'https://a.com/x',
      'https://c.com/z',
      'https://b.com/y',
    ]);
  });
});

// ── fusedSearch orchestration (mock runOne — zero network) ──

describe('fusedSearch (orchestration over injected runOne)', () => {
  it('cross-engine unique results merge; consensus votes rank first; provenance carries the engine trail', async () => {
    const res = await fusedSearch(
      { query: 'closure', engines: ['bing', 'ddg'], maxResults: 5 },
      {
        runOne: async (engine) => {
          if (engine === 'bing') {
            return [
              { title: 'shared', url: 'https://shared.com/x', snippet: 's', providerRank: 1 },
              { title: 'bing-only', url: 'https://bing.com/only', snippet: 's', providerRank: 2 },
            ];
          }
          return [{ title: 'shared', url: 'https://shared.com/x', snippet: 's', providerRank: 1 }];
        },
      },
    );
    expect(res.results.length).toBe(2);
    expect(res.results[0]?.url).toBe('https://shared.com/x'); // consensus first
    expect(res.results[0]?.engines).toEqual(['bing', 'ddg']);
    expect(res.results[0]?.provenance.map((p) => p.engine).sort()).toEqual(['bing', 'ddg']);
    expect(res.results[1]?.url).toBe('https://bing.com/only');
    expect(res.engineStats.bing.successes).toBe(1);
    expect(res.scoreVersion).toBe(SCORE_VERSION);
    expect(res.funnel.uniqueCandidates).toBe(2);
  });

  it('OR alternatives become extra variants (tier-capped); engine × variant fan-out', async () => {
    const seen: Array<[string, string]> = [];
    const res = await fusedSearch(
      { query: 'closure OR orison OR amiya', engines: ['bing'], tier: 'complex', maxResults: 5 },
      {
        runOne: async (engine, q) => {
          seen.push([engine, q]);
          return [
            { title: q, url: `https://example.com/${encodeURIComponent(q)}`, providerRank: 1 },
          ];
        },
      },
    );
    expect(res.queriesUsed).toEqual(['closure', 'orison', 'amiya']);
    expect(seen.length).toBe(3);
  });

  it('CR fix: explicit queries keep the at-most-3 guarantee even on a low tier', async () => {
    const seen: string[] = [];
    const res = await fusedSearch(
      {
        query: 'closure',
        queries: ['v1', 'v2', 'v3'],
        engines: ['bing'],
        tier: 'simple',
        maxResults: 5,
      },
      {
        runOne: async (_engine, q) => {
          seen.push(q);
          return [
            { title: q, url: `https://example.com/${encodeURIComponent(q)}`, providerRank: 1 },
          ];
        },
      },
    );
    // Explicit variant list overrides the simple-tier cap of 1; the TOTAL
    // stays bounded at 3 (design: at most 3 query variants).
    expect(res.queriesUsed).toEqual(['closure', 'v1', 'v2']);
    expect(seen.length).toBe(3);
  });

  it('site: in the query applies the local domain filter to merged rows', async () => {
    const res = await fusedSearch(
      { query: 'closure site:github.com', engines: ['bing'], maxResults: 5 },
      {
        runOne: async () => [
          { title: 'in', url: 'https://github.com/closure', providerRank: 1 },
          { title: 'out', url: 'https://example.com/closure', providerRank: 2 },
        ],
      },
    );
    expect(res.results.map((r) => r.url)).toEqual(['https://github.com/closure']);
    // cleaned query strips site: before engines see it
    expect(res.query).toBe('closure site:github.com');
  });

  it('partial failure: one engine erroring never aborts siblings — lands in engineStats + warnings', async () => {
    const res = await fusedSearch(
      { query: 'x', engines: ['bing', 'ddg'], maxResults: 5 },
      {
        runOne: async (engine) => {
          if (engine === 'bing') throw new Error('bing http 403');
          return [{ title: 'ddg-hit', url: 'https://ddg.com/x', providerRank: 1 }];
        },
      },
    );
    expect(res.results.length).toBe(1);
    expect(res.engineStats.bing.errors).toBe(1);
    expect(res.engineStats.ddg.successes).toBe(1);
    expect(res.warnings[0]).toContain('bing: 1/1 attempts failed');
  });

  it('all engines failing → zero results + per-engine warnings (NOT a throw)', async () => {
    const res = await fusedSearch(
      { query: 'x', engines: ['bing', 'ddg'] },
      {
        runOne: async () => {
          throw new Error('nope');
        },
      },
    );
    expect(res.results).toEqual([]);
    expect(res.warnings.length).toBe(2);
  });

  it('empty engine list → warning, no implicit fallback', async () => {
    const res = await fusedSearch({ query: 'x', engines: [] }, { runOne: async () => [] });
    expect(res.results).toEqual([]);
    expect(res.warnings).toContain('No available engines; no implicit fallback');
  });

  it('caller abort propagates (post-fanout abort check)', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      fusedSearch(
        { query: 'x', engines: ['bing'] },
        { signal: controller.signal, runOne: async () => [] },
      ),
    ).rejects.toThrow();
  });
});
