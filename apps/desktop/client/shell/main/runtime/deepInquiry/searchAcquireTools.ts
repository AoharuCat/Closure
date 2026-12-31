import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { InquiryGenrePreset } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { assertWithinProject, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import {
  mergeSearchHits,
  runWikiSiteSearches,
  wikiOutboundAllowlist,
} from '../../ipc/toolHandlers/wikiHandlers';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';
import { captureRenderedPage } from '@closure/media-research/research/renderCapture';
import {
  buildUrlCacheKey,
  buildWikiCacheKey,
  getResearchCacheEntry,
  promoteResearchCacheToMaterial,
  searchResearchCachePool,
  upsertResearchCacheEntry,
  type ResearchCacheEntry,
} from '../../research/researchCachePool';
import { readSearchConfig } from '@closure/media-research/research/searchConfig';
import {
  readSearchBoostPage,
  SearchBoostPageError,
  defaultSearchBoostPageCache,
} from '@closure/media-research/research/searchBoostPageService';
import { splitBilingualQueryVariants } from '@closure/media-research/research/searchBoostFusion';
import { runSearchBoostFusion, type SearchBoostRunnerDeps } from '@closure/media-research/research/searchBoostRunner';
import {
  DYNAMIC_WIKI_FARM_DOMAINS,
  extractDynamicWikiSitesFromUrls,
  loadWikiSites,
  parseMediaWikiUrlToSite,
} from '@closure/media-research/research/wikiSites';
import {
  canPersistFetchedPage,
  collectTrustedWikiHosts,
  extractFocusedSearchQueries,
  extractHostLower,
  extractSearchFocusAnchors,
  extractTitleFromMarkdown,
  looksLikeEmptyOrSpaShell,
  rankRelevantCacheDocs,
  scoreWebHitForDeepFetch,
  shouldAcceptWebHitForDeepFetch,
  type SearchFocusAnchors,
} from '@closure/shell-core/runtime/deepInquiry/searchQueryFocus';
export { extractFocusedSearchQueries };
export interface InquiryWebSearchHit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly engines: readonly string[];
  readonly siteId?: string;
  readonly wikiTitle?: string;
  readonly sourceKind?: 'wiki' | 'web';
}
export interface InquiryWebSearchResult {
  readonly query: string;
  readonly queryVariants: readonly string[];
  readonly hits: readonly InquiryWebSearchHit[];
  readonly warnings: readonly string[];
}
export interface InquiryFetchedPage {
  readonly url: string;
  readonly finalUrl: string;
  readonly title: string;
  readonly markdown: string;
  readonly cacheKey: string;
  readonly siteId?: string;
  readonly fromCache: boolean;
  readonly via: string;
}
export interface DeepInquiryWebResearchResult {
  readonly query: string;
  readonly hits: readonly InquiryWebSearchHit[];
  readonly fetchedPages: readonly InquiryFetchedPage[];
  readonly cachePoolEntries: readonly ResearchCacheEntry[];
  readonly persistedCacheKeys: readonly string[];
  readonly warnings: readonly string[];
  readonly formattedMarkdown: string;
}

export interface AcquireMaterialResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly relPath?: string;
  readonly derivedRelPath?: string;
  readonly materialId?: string;
  readonly charCount?: number;
  readonly cacheKey?: string;
}

export interface InquirySearchAcquireAdapter {
  searchWeb(input: {
    query: string;
    focusedQueries?: readonly string[];
    genrePreset?: InquiryGenrePreset;
    limit?: number;
    signal?: AbortSignal;
    projectPath?: string;
  }): Promise<InquiryWebSearchResult>;
  fetchCleanMarkdown(input: {
    url: string;
    maxBytes?: number;
    maxChars?: number;
    focus?: string;
    relevanceAnchors?: SearchFocusAnchors;
    trustedWikiHost?: boolean;
    signal?: AbortSignal;
    projectPath?: string;
    siteId?: string;
    wikiTitle?: string;
    refresh?: boolean;
  }): Promise<{
    ok: boolean;
    title?: string;
    finalUrl?: string;
    markdown: string;
    cacheKey?: string;
    fromCache?: boolean;
    persisted?: boolean;
    via?: string;
    captchaRequired?: boolean;
    error?: string;
  }>;
}

let overrideSearchAdapter: InquirySearchAcquireAdapter | null = null;

export function setInquirySearchAcquireAdapterForTests(
  adapter: InquirySearchAcquireAdapter | null,
): void {
  overrideSearchAdapter = adapter;
}

/**
 * Generates multi-source wiki & subculture query variants for anime/game/niche-lore/Mod/historical
 * research, while supporting bilingual CJK/English splitting and dynamic wiki farm discovery
 * (`miraheze.org`, `fandom.com`, `paradoxwikis.com`, `huijiwiki.com`, `wiki.gg`).
 */
export function generateNicheLoreQueryVariants(
  query: string,
  genrePreset?: InquiryGenrePreset,
): string[] {
  const clean = query.trim();
  if (!clean) return [];
  const focused = extractFocusedSearchQueries(clean, 3);
  const primary = focused[0] ?? clean.slice(0, 64).trim();
  const isNiche =
    genrePreset === 'niche-lore-archivist' ||
    /(同人|二次元|原作|原著|设定|考据|萌娘|bwiki|prts|fandom|miraheze|paradox|huiji|wiki|mod|钢铁雄心|烈焰升腾|hoi4|tfr|型月|方舟|原神|战锤|克苏鲁|联动|穿越|转生)/i.test(
      clean,
    );

  if (!isNiche) {
    if (focused.length > 1) return focused;
    const bilingual = splitBilingualQueryVariants(primary);
    const out = [primary];
    if (bilingual.latin && bilingual.latin !== primary) out.push(bilingual.latin);
    if (bilingual.cjk && bilingual.cjk !== primary && out.length < 3) out.push(bilingual.cjk);
    return out;
  }

  const siteAnchor = primary.slice(0, 48).trim();
  if (focused.length > 1) {
    return [
      ...focused,
      `${siteAnchor} (site:zh.moegirl.org.cn OR site:wiki.biligame.com OR site:prts.wiki OR site:miraheze.org OR site:paradoxwikis.com)`,
    ];
  }
  return [
    primary,
    `${siteAnchor} (site:zh.moegirl.org.cn OR site:wiki.biligame.com OR site:prts.wiki OR site:miraheze.org OR site:paradoxwikis.com)`,
    `${siteAnchor} (site:huijiwiki.com OR site:fandom.com OR site:wiki.gg) 设定 考据 wiki`,
  ];
}

function computeInquiryCacheKey(url: string, siteId?: string, wikiTitle?: string): string {
  if (siteId && wikiTitle) {
    return buildWikiCacheKey(siteId, wikiTitle);
  }
  const parsedWiki = parseMediaWikiUrlToSite(url);
  if (parsedWiki) {
    return buildWikiCacheKey(parsedWiki.site.id, parsedWiki.title);
  }
  return buildUrlCacheKey(url);
}

function scoreHitForDeepFetch(hit: InquiryWebSearchHit, anchors?: SearchFocusAnchors): number {
  return scoreWebHitForDeepFetch(hit, DYNAMIC_WIKI_FARM_DOMAINS, anchors);
}

function isOfflineTestNetworkGuardActive(): boolean {
  return process.env.VITEST === 'true' && process.env.CLOSURE_ALLOW_LIVE_NET_IN_TESTS !== '1';
}

const productionSearchAcquireAdapter: InquirySearchAcquireAdapter = {
  async searchWeb(input, runnerDeps?: SearchBoostRunnerDeps): Promise<InquiryWebSearchResult> {
    const cleanQuery = input.query.trim();
    if (!cleanQuery) {
      return { query: '', queryVariants: [], hits: [], warnings: [] };
    }
    const focusedQueries =
      input.focusedQueries && input.focusedQueries.length > 0
        ? [...input.focusedQueries]
        : extractFocusedSearchQueries(cleanQuery, 3);
    const primaryQuery = focusedQueries[0] ?? cleanQuery;
    const variants = generateNicheLoreQueryVariants(cleanQuery, input.genrePreset);
    if (isOfflineTestNetworkGuardActive() && !runnerDeps) {
      return {
        query: primaryQuery,
        queryVariants: variants,
        hits: [],
        warnings: ['vitest-offline-guard'],
      };
    }
    const effectiveLimit = Math.min(40, Math.max(8, input.limit ?? 16));
    const warnings: string[] = [];

    let wikiOverrides: ReturnType<typeof readSearchConfig>['wikiSitesOverrides'];
    try {
      wikiOverrides = readSearchConfig().wikiSitesOverrides;
    } catch {
      wikiOverrides = undefined;
    }
    const activeWikiSites = loadWikiSites(wikiOverrides);
    const wikiAllowlist = wikiOutboundAllowlist(activeWikiSites);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (input.signal) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const wikiQueries = focusedQueries.slice(0, 2);
      const [wikiBatches, webOutcome] = await Promise.all([
        Promise.all(
          wikiQueries.map((wq) =>
            runWikiSiteSearches({
              sites: activeWikiSites,
              query: wq,
              limit: Math.min(20, effectiveLimit),
              allowlist: wikiAllowlist,
              signal: controller.signal,
            }).catch((err): Awaited<ReturnType<typeof runWikiSiteSearches>> => {
              warnings.push(`wiki-search: ${err instanceof Error ? err.message : String(err)}`);
              return [];
            }),
          ),
        ),
        runSearchBoostFusion(
          {
            query: primaryQuery,
            queries: variants,
            limit: effectiveLimit,
            pool: 'auto',
          },
          {
            ...runnerDeps,
            signal: controller.signal,
          },
        ).catch((err) => {
          warnings.push(`web-search: ${err instanceof Error ? err.message : String(err)}`);
          return { hits: [], warnings: [] as string[] };
        }),
      ]);
      const wikiEntries = wikiBatches.flat();

      if (webOutcome.warnings?.length) {
        warnings.push(...webOutcome.warnings);
      }

      const discoveredUrls = webOutcome.hits.map((h) => h.url);
      const existingApiBases = new Set(activeWikiSites.map((s) => s.apiBaseUrl.toLowerCase()));
      const dynamicWikiSites = extractDynamicWikiSitesFromUrls(discoveredUrls, 4).filter(
        (s) => !existingApiBases.has(s.apiBaseUrl.toLowerCase()),
      );

      let dynamicEntries: Awaited<ReturnType<typeof runWikiSiteSearches>> = [];
      if (dynamicWikiSites.length > 0 && !controller.signal.aborted) {
        const dynamicAllowlist = wikiOutboundAllowlist(dynamicWikiSites);
        dynamicEntries = await runWikiSiteSearches({
          sites: dynamicWikiSites,
          query: primaryQuery,
          limit: Math.min(16, effectiveLimit),
          allowlist: dynamicAllowlist,
          signal: controller.signal,
        }).catch(() => []);
      }

      const mergedWikiHits = mergeSearchHits([...dynamicEntries, ...wikiEntries]).slice(
        0,
        Math.min(24, effectiveLimit),
      );

      const seenUrlKeys = new Set<string>();
      const combinedHits: InquiryWebSearchHit[] = [];

      for (const wh of mergedWikiHits) {
        const urlKey = buildUrlCacheKey(wh.url);
        if (seenUrlKeys.has(urlKey)) continue;
        seenUrlKeys.add(urlKey);
        combinedHits.push({
          title: wh.title,
          url: wh.url,
          snippet: wh.snippet,
          engines: [`wiki:${wh.site}`],
          siteId: wh.site,
          wikiTitle: wh.title,
          sourceKind: 'wiki',
        });
      }

      for (const h of webOutcome.hits) {
        const urlKey = buildUrlCacheKey(h.url);
        if (seenUrlKeys.has(urlKey)) continue;
        seenUrlKeys.add(urlKey);
        const parsedWiki = parseMediaWikiUrlToSite(h.url);
        combinedHits.push({
          title: h.title,
          url: h.url,
          snippet: h.snippet,
          engines: h.engines ?? (h.engine ? [h.engine] : []),
          ...(parsedWiki
            ? {
                siteId: parsedWiki.site.id,
                wikiTitle: parsedWiki.title,
                sourceKind: 'wiki' as const,
              }
            : { sourceKind: 'web' as const }),
        });
      }

      return {
        query: primaryQuery,
        queryVariants: variants,
        hits: combinedHits.slice(0, effectiveLimit),
        warnings,
      };
    } finally {
      if (input.signal) input.signal.removeEventListener('abort', onAbort);
    }
  },

  async fetchCleanMarkdown(input) {
    const cacheKey = computeInquiryCacheKey(input.url, input.siteId, input.wikiTitle);

    // 1. Scheme C project SQLite FTS5 cache hit (0 network, cross-restart!)
    if (input.projectPath && !input.refresh) {
      const cached = getResearchCacheEntry({
        projectPath: input.projectPath,
        cacheKey,
      });
      if (cached && cached.contentMarkdown.trim().length > 0) {
        return {
          ok: true,
          title: cached.title,
          finalUrl: cached.finalUrl,
          markdown: cached.contentMarkdown,
          cacheKey: cached.cacheKey,
          fromCache: true,
          via: 'research-cache-pool',
        };
      }
    }

    if (isOfflineTestNetworkGuardActive()) {
      return { ok: false, markdown: '', cacheKey, error: 'vitest-offline-guard' };
    }

    const persistToCache = (title: string, finalUrl: string, markdown: string): boolean => {
      if (!input.projectPath || !markdown.trim()) return false;
      if (
        !canPersistFetchedPage(title, finalUrl, markdown, input.relevanceAnchors, {
          siteId: input.siteId,
          trustedWikiHost: input.trustedWikiHost,
        })
      ) {
        return false;
      }
      upsertResearchCacheEntry({
        projectPath: input.projectPath,
        cacheKey,
        sourceKind: 'deep-inquiry',
        url: input.url,
        finalUrl,
        ...(input.siteId ? { siteId: input.siteId } : {}),
        title,
        contentMarkdown: markdown,
      });
      return true;
    };

    const windowChars = Math.max(8_000, input.maxChars ?? 160_000);
    let allowlist: string[] = [];
    let jinaFallbackEnabled = false;
    try {
      const cfg = readSearchConfig();
      jinaFallbackEnabled = cfg.jinaFallbackEnabled === true;
      allowlist = wikiOutboundAllowlist(loadWikiSites(cfg.wikiSitesOverrides));
    } catch {
      allowlist = [];
    }

    const tryRenderCapture = (targetUrl: string) =>
      captureRenderedPage(targetUrl, {
        projectDir: input.projectPath || process.cwd(),
        includeText: true,
        captureImages: false,
        allowDiskWrite: false,
        ...(input.signal ? { signal: input.signal } : {}),
        allowlist,
      });

    try {
      const read = await readSearchBoostPage(
        input.url,
        {
          windowChars,
          ...(input.focus ? { focus: input.focus } : {}),
          jinaFallbackEnabled,
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.projectPath ? { projectDir: input.projectPath } : {}),
          allowlist,
        },
        { cache: defaultSearchBoostPageCache, allowlist },
      );
      const finalUrl = read.finalUrl || input.url;
      let markdown = read.content.trim();
      let via: string = read.via;

      if (
        read.kind === 'html' &&
        !input.signal?.aborted &&
        looksLikeEmptyOrSpaShell(markdown, read.rawBody)
      ) {
        const rendered = await tryRenderCapture(finalUrl);
        if (!rendered.ok && rendered.captchaRequired) {
          return {
            ok: false,
            finalUrl,
            markdown: '',
            cacheKey,
            captchaRequired: true,
            error: rendered.error,
          };
        }
        if (rendered.ok && rendered.text.trim().length > markdown.length) {
          markdown = rendered.text.trim();
          via = 'render-capture';
        }
      }

      if (!markdown) {
        return { ok: false, finalUrl, markdown: '', cacheKey, error: '抓取外部信源正文为空' };
      }

      const resolvedTitle = extractTitleFromMarkdown(markdown, input.wikiTitle?.trim() || finalUrl);
      const persisted = persistToCache(resolvedTitle, finalUrl, markdown);
      return {
        ok: true,
        title: resolvedTitle,
        finalUrl,
        markdown,
        cacheKey,
        fromCache: false,
        persisted,
        via,
      };
    } catch (err) {
      const isAntiBotOrEmpty =
        err instanceof SearchBoostPageError &&
        (err.kind === 'empty' ||
          (err.kind === 'http' &&
            (err.httpStatus === 403 ||
              err.httpStatus === 503 ||
              /\bHTTP (?:403|503)\b/.test(err.message))));

      if (isAntiBotOrEmpty && !input.signal?.aborted) {
        try {
          const rendered = await tryRenderCapture(input.url);
          if (!rendered.ok && rendered.captchaRequired) {
            return {
              ok: false,
              markdown: '',
              cacheKey,
              captchaRequired: true,
              error: rendered.error,
            };
          }
          if (rendered.ok && rendered.text.trim().length > 0) {
            const markdown = rendered.text.trim();
            const resolvedTitle = extractTitleFromMarkdown(
              markdown,
              input.wikiTitle?.trim() || input.url,
            );
            const persisted = persistToCache(resolvedTitle, input.url, markdown);
            return {
              ok: true,
              title: resolvedTitle,
              finalUrl: input.url,
              markdown,
              cacheKey,
              fromCache: false,
              persisted,
              via: 'render-capture',
            };
          }
        } catch {
          // Fall through to structured error return
        }
      }

      return {
        ok: false,
        markdown: '',
        cacheKey,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export async function webSearchForInquiry(
  input: Parameters<InquirySearchAcquireAdapter['searchWeb']>[0],
): ReturnType<InquirySearchAcquireAdapter['searchWeb']> {
  return (overrideSearchAdapter ?? productionSearchAcquireAdapter).searchWeb(input);
}

export async function webFetchCleanForInquiry(
  input: Parameters<InquirySearchAcquireAdapter['fetchCleanMarkdown']>[0],
): ReturnType<InquirySearchAcquireAdapter['fetchCleanMarkdown']> {
  const result = await (overrideSearchAdapter ?? productionSearchAcquireAdapter).fetchCleanMarkdown(
    input,
  );
  if (result.ok && result.markdown.trim() && input.projectPath && !result.fromCache) {
    const cacheKey =
      result.cacheKey || computeInquiryCacheKey(input.url, input.siteId, input.wikiTitle);
    const finalUrl = result.finalUrl || input.url;
    const title =
      result.title?.trim() ||
      extractTitleFromMarkdown(result.markdown, input.wikiTitle || input.url);
    const allowPersist = canPersistFetchedPage(
      title,
      finalUrl,
      result.markdown,
      input.relevanceAnchors,
      { siteId: input.siteId, trustedWikiHost: input.trustedWikiHost },
    );
    if (allowPersist && result.persisted !== true) {
      upsertResearchCacheEntry({
        projectPath: input.projectPath,
        cacheKey,
        sourceKind: 'deep-inquiry',
        url: input.url,
        finalUrl,
        ...(input.siteId ? { siteId: input.siteId } : {}),
        title,
        contentMarkdown: result.markdown,
      });
    }
    return { ...result, title, finalUrl, cacheKey, persisted: allowPersist };
  }
  return result;
}

/**
 * Full-depth web + multi-Wiki research routine: relevance-gated SQLite cache recall,
 * purified multi-Wiki/SearchBoost search, and relevance-gated deep-read + cache persistence.
 */
export async function deepResearchWebAndWikisForInquiry(input: {
  projectPath: string;
  query: string;
  genrePreset?: InquiryGenrePreset;
  searchLimit?: number;
  maxDeepReadPages?: number;
  perPagePromptChars?: number;
  signal?: AbortSignal;
}): Promise<DeepInquiryWebResearchResult> {
  const projectRoot = path.resolve(input.projectPath);
  const focusedQueries = extractFocusedSearchQueries(input.query, 3);
  const primaryQuery = focusedQueries[0] ?? input.query.trim();
  const anchors = extractSearchFocusAnchors(input.query);
  const warnings: string[] = [];
  const persistedCacheKeys: string[] = [];
  const fetchedPages: InquiryFetchedPage[] = [];
  const seenKeys = new Set<string>();

  // 1. Recall relevant cached articles using purified queries + strict anchor gating (no blind fallback)
  const cachePoolEntries: ResearchCacheEntry[] = [];
  try {
    const candidateByKey = new Map<string, ResearchCacheEntry>();
    const cacheQueries =
      anchors.allAnchors.length > 0
        ? [input.query, ...anchors.allAnchors.slice(0, 4)]
        : focusedQueries;
    for (const cq of cacheQueries) {
      const cacheHits = searchResearchCachePool({
        projectPath: projectRoot,
        query: cq,
        limit: 8,
      });
      for (const hit of cacheHits) {
        if (candidateByKey.has(hit.cacheKey)) continue;
        const full = getResearchCacheEntry({ projectPath: projectRoot, cacheKey: hit.cacheKey });
        if (full) candidateByKey.set(full.cacheKey, full);
      }
    }
    const rankedCache = rankRelevantCacheDocs(
      [...candidateByKey.values()],
      (e) => ({
        title: e.title,
        url: e.finalUrl || e.url,
        text: `${e.summary}\n${e.contentMarkdown}`,
        fetchedAtMs: e.fetchedAtMs,
      }),
      anchors,
      { allowEmptyAnchors: true, limit: 6 },
    );
    for (const entry of rankedCache) {
      seenKeys.add(entry.cacheKey);
      cachePoolEntries.push(entry);
    }
  } catch {
    // Graceful fallback when project SQLite is unavailable
  }

  // 2. Multi-Wiki + SearchBoost Fusion + Dynamic Wiki Farm Discovery with purified queries
  let hits: readonly InquiryWebSearchHit[] = [];
  try {
    const searchRes = await webSearchForInquiry({
      query: primaryQuery,
      focusedQueries,
      genrePreset: input.genrePreset,
      limit: input.searchLimit ?? 16,
      signal: input.signal,
      projectPath: projectRoot,
    });
    hits = searchRes.hits;
    warnings.push(...searchRes.warnings);
  } catch (err) {
    warnings.push(`search-failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Relevance-gated deep-read (skip off-topic noise hits before fetching or persisting)
  const trustedWikiHosts = collectTrustedWikiHosts(hits, anchors);
  const acceptedHits = hits.filter((h) =>
    shouldAcceptWebHitForDeepFetch(h, anchors, trustedWikiHosts),
  );
  const prioritized = [...acceptedHits]
    .sort((a, b) => scoreHitForDeepFetch(b, anchors) - scoreHitForDeepFetch(a, anchors))
    .slice(0, Math.max(1, input.maxDeepReadPages ?? 10));

  const concurrency = 4;
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < prioritized.length) {
      if (input.signal?.aborted) break;
      const hit = prioritized[cursor]!;
      cursor += 1;
      const cacheKey = computeInquiryCacheKey(hit.url, hit.siteId, hit.wikiTitle);
      if (seenKeys.has(cacheKey)) continue;
      seenKeys.add(cacheKey);
      try {
        const trustedWikiHost = trustedWikiHosts.has(extractHostLower(hit.url));
        const fetched = await webFetchCleanForInquiry({
          url: hit.url,
          projectPath: projectRoot,
          siteId: hit.siteId,
          wikiTitle: hit.wikiTitle ?? hit.title,
          focus: primaryQuery,
          relevanceAnchors: anchors,
          trustedWikiHost,
          maxChars: 160_000,
          signal: input.signal,
        });
        if (fetched.ok && fetched.markdown.trim()) {
          const finalUrl = fetched.finalUrl || hit.url;
          const title = fetched.title || hit.title;
          if (
            !canPersistFetchedPage(title, finalUrl, fetched.markdown, anchors, {
              siteId: hit.siteId,
              trustedWikiHost,
            })
          ) {
            continue;
          }
          const finalKey = fetched.cacheKey || cacheKey;
          if (!fetched.fromCache && fetched.persisted !== false) {
            persistedCacheKeys.push(finalKey);
          }
          fetchedPages.push({
            url: hit.url,
            finalUrl,
            title,
            markdown: fetched.markdown,
            cacheKey: finalKey,
            ...(hit.siteId ? { siteId: hit.siteId } : {}),
            fromCache: Boolean(fetched.fromCache),
            via: fetched.via ?? 'web-fetch',
          });
        } else if (fetched.captchaRequired) {
          warnings.push(`captcha-required:${hit.url}`);
        }
      } catch (err) {
        warnings.push(
          `fetch-failed(${hit.url}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, prioritized.length) }, () => runWorker()),
  );

  // 4. Format full rich evidence block for sister synthesis
  const perPageBudget = Math.max(4_000, input.perPagePromptChars ?? 12_000);
  const blocks: string[] = [];

  if (cachePoolEntries.length > 0) {
    blocks.push(
      '### 本项目考据缓存池命中（跨重启复用，零重复联网）\n' +
        cachePoolEntries
          .map((entry) => {
            const excerpt =
              entry.contentMarkdown.length > perPageBudget
                ? `${entry.contentMarkdown.slice(0, perPageBudget)}\n…（完整正文共 ${entry.charCount} 字已存于缓存池 cacheKey=${entry.cacheKey}）`
                : entry.contentMarkdown;
            return `#### [${entry.title}](${entry.finalUrl || entry.url})（来源：${entry.sourceKind}${entry.siteId ? `/${entry.siteId}` : ''}，共 ${entry.charCount} 字）\n${excerpt}`;
          })
          .join('\n\n'),
    );
  }

  if (fetchedPages.length > 0) {
    blocks.push(
      '### 真联网 Wiki 与权威网页全文深读（已自动沉淀进本项目考据缓存池）\n' +
        fetchedPages
          .map((page) => {
            const excerpt =
              page.markdown.length > perPageBudget
                ? `${page.markdown.slice(0, perPageBudget)}\n…（完整正文共 ${page.markdown.length} 字已自动沉淀至考据缓存池 cacheKey=${page.cacheKey}）`
                : page.markdown;
            return `#### [${page.title}](${page.finalUrl})（${page.fromCache ? '缓存池命中' : `实时深读/${page.via}`}${page.siteId ? ` · ${page.siteId}` : ''}）\n${excerpt}`;
          })
          .join('\n\n'),
    );
  }

  const fetchedUrlKeys = new Set([
    ...fetchedPages.map((p) => buildUrlCacheKey(p.url)),
    ...cachePoolEntries.map((c) => buildUrlCacheKey(c.url)),
  ]);
  const remainingHits = acceptedHits.filter((h) => !fetchedUrlKeys.has(buildUrlCacheKey(h.url)));
  if (remainingHits.length > 0) {
    blocks.push(
      '### 其余多源检索线索索引\n' +
        remainingHits
          .map((h) => `- [${h.title}](${h.url})${h.siteId ? ` [${h.siteId}]` : ''}：${h.snippet}`)
          .join('\n'),
    );
  }

  return {
    query: input.query,
    hits,
    fetchedPages,
    cachePoolEntries,
    persistedCacheKeys,
    warnings,
    formattedMarkdown: blocks.join('\n\n'),
  };
}

/**
 * Promotes a Scheme C research cache pool entry into formal project materials
 * (`<project>/materials/online/`) via `promoteResearchCacheToMaterial`.
 */
export async function promoteInquiryCacheToMaterial(input: {
  projectPath: string;
  cacheKey: string;
  category?: 'community-wiki' | 'criticism' | 'author-interview' | 'other';
}): Promise<AcquireMaterialResult> {
  const promoted = await promoteResearchCacheToMaterial(input);
  if (!promoted.ok) {
    return { ok: false, error: promoted.error, cacheKey: input.cacheKey };
  }
  return {
    ok: true,
    materialId: promoted.materialId,
    relPath: promoted.relPath,
    cacheKey: input.cacheKey,
  };
}

/**
 * Downloads external URL (or saves curated markdown content) into
 * `<project>/materials/acquired/<slug>.md` via `atomicWriteFileSync`,
 * persists a copy into Scheme C research cache pool, and runs `ingestMaterial`
 * so it immediately becomes an indexed local material!
 */
export async function acquireSourceToMaterials(input: {
  projectPath: string;
  title: string;
  url?: string;
  markdownContent?: string;
  cacheKey?: string;
  promoteFromCachePool?: boolean;
  category?: 'community-wiki' | 'criticism' | 'author-interview' | 'other';
  signal?: AbortSignal;
}): Promise<AcquireMaterialResult> {
  const root = path.resolve(input.projectPath);

  if (input.promoteFromCachePool && (input.cacheKey || input.url)) {
    const key = input.cacheKey?.trim() || buildUrlCacheKey(input.url!);
    const promoted = await promoteInquiryCacheToMaterial({
      projectPath: root,
      cacheKey: key,
      category: input.category,
    });
    if (promoted.ok) return promoted;
  }

  const materialsRoot = path.join(root, 'materials');
  const acquiredDir = path.join(materialsRoot, 'acquired');
  assertNotShowcaseSandboxWrite({ projectPath: root, targetPath: acquiredDir });
  assertWithinProject(root, acquiredDir);
  assertWritableSafePath(root);
  assertWritableSafePath(acquiredDir);

  let content = input.markdownContent?.trim() ?? '';
  let resolvedTitle = input.title.trim() || 'acquired-source';
  let resolvedCacheKey = input.cacheKey;
  if (!content && input.url) {
    const fetched = await webFetchCleanForInquiry({
      url: input.url,
      projectPath: root,
      signal: input.signal,
    });
    if (!fetched.ok || !fetched.markdown.trim()) {
      return {
        ok: false,
        error: fetched.error ?? '抓取外部信源正文为空',
      };
    }
    content = fetched.markdown;
    resolvedCacheKey = fetched.cacheKey;
    if (fetched.title && !input.title.trim()) {
      resolvedTitle = fetched.title;
    }
  } else if (content && input.url) {
    const key = resolvedCacheKey || computeInquiryCacheKey(input.url);
    resolvedCacheKey = key;
    upsertResearchCacheEntry({
      projectPath: root,
      cacheKey: key,
      sourceKind: 'deep-inquiry',
      url: input.url,
      finalUrl: input.url,
      title: resolvedTitle,
      contentMarkdown: content,
    });
  }

  if (!content) {
    return { ok: false, error: '无可用信源内容落盘' };
  }

  const safeBase = sanitizeDiskName(resolvedTitle).slice(0, 64) || 'acquired-source';
  const fileName = `${safeBase}.md`;
  const targetAbs = path.join(acquiredDir, fileName);

  return withProjectLock(root, async () => {
    assertNotShowcaseSandboxWrite({ projectPath: root, targetPath: targetAbs });
    assertWithinProject(root, targetAbs);
    assertWritableSafePath(targetAbs);
    mkdirSync(acquiredDir, { recursive: true });

    const headerLines = [
      `# ${resolvedTitle}`,
      ...(input.url ? [`\n> 来源 URL：${input.url}`] : []),
      `> 入库时间：${new Date().toISOString()}\n`,
    ];
    const fullMarkdown = `${headerLines.join('\n')}\n${content}\n`;
    atomicWriteFileSync(targetAbs, fullMarkdown, 'utf8');

    const sourceRelPath = `acquired/${fileName}`;
    const projectId = (() => {
      try {
        return getProject(root)?.projectId ?? 'local-project';
      } catch {
        return 'local-project';
      }
    })();
    const ingestFn = getDbRuntimePorts().materialIngest?.ingestMaterial;
    if (typeof ingestFn !== 'function')
      throw new Error('core-port-unregistered:dbRuntimePorts.materialIngest.ingestMaterial');
    const ingested = (await ingestFn(
      { scope: 'project', projectId, materialsRoot },
      sourceRelPath,
    )) as Awaited<
      ReturnType<typeof import('../../ipc/toolHandlers/materialIngest').ingestMaterial>
    >;
    if (!ingested.ok) {
      return {
        ok: false,
        relPath: `materials/${sourceRelPath}`,
        error: ingested.error,
        ...(resolvedCacheKey ? { cacheKey: resolvedCacheKey } : {}),
      };
    }

    return {
      ok: true,
      relPath: `materials/${sourceRelPath}`,
      derivedRelPath: `materials/${ingested.derivedRelPath}`,
      materialId: ingested.material.materialId,
      charCount: ingested.material.quality.charCount,
      ...(resolvedCacheKey ? { cacheKey: resolvedCacheKey } : {}),
    };
  });
}

// Re-export assertPublicHttpUrl helper availability check for downstream consumers if needed
export { assertPublicHttpUrl };
