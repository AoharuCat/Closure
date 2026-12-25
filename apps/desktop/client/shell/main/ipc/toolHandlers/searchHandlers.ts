/**
 * Web search tool handler (`web_search`): parallel SearchBoost fusion (default) or explicit
 * sequential searchChain. Never throws; degrades all config/probe/network errors to friendly output.
 */
import type { SearchConfig } from '@closure/shared-contracts';
import { DEFAULT_SEARCH_CONFIG } from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { emitRuntimeIncident } from '@closure/shell-core/observability/incidentSink';
import {
  EngineGate,
  LruTtlCache,
  createSearchResultCache,
} from '@closure/shell-core/research/netGuard';
import {
  isWebContentBlockedForTrack,
  partitionCacheByTrack,
  resolveToolTrackAllowAdult,
} from '../dualTrackShellHelpers';
import type {
  EngineAdapter,
  EngineFailureReason,
  EngineFetcher,
  SearchHit,
} from '@closure/media-research/research/searchEngines';
import type { SearchBoostInnerFetch } from '@closure/media-research/research/searchBoostTransport';
import {
  mergeFusedCandidates,
  normalizeSearchHit,
  publicFusedRow,
  rankFusedRows,
  resultKey,
  selectDiverse,
  type MergedCandidate,
  type MergedInput,
  type PublicFusedRow,
  type SearchBoostRanking,
} from '@closure/media-research/research/searchBoostFusion';
import { buildEngineAdapters, readSearchConfig } from '@closure/media-research/research/searchConfig';
import { runSearchChain, type SearchChainOutcome } from '@closure/media-research/research/searchChain';
import { runSearchBoostFusion, runSearchBoostFusionRows } from '@closure/media-research/research/searchBoostRunner';
import {
  runXSearch,
  X_RUN_DEADLINE_MS,
  X_RUN_HTTP_BUDGET,
  type XSearchOutcome,
} from '@closure/media-research/research/searchBoostXRunner';
import {
  runRedditSearch,
  REDDIT_OP_DEADLINE_MS,
  REDDIT_OP_HTTP_BUDGET,
  type RedditSearchOutcome,
} from '@closure/media-research/research/searchBoostRedditRunner';
import {
  maskRedditIndexHit,
  refreshRedditSearchOutcome,
  validateRedditSearchWindow,
} from '@closure/media-research/research/searchBoostRedditRunner';
import {
  redditPermalinkIdentity,
  type RedditPostEvidence,
} from '@closure/media-research/research/searchBoostRedditModel';
import { createSearchBoostRunBounds } from '@closure/media-research/research/searchBoostTransport';
import { mergeCommunityResults } from '@closure/media-research/research/searchBoostXCommunity';
import { createXPipeline, type XPost } from '@closure/media-research/research/searchBoostXPipeline';
import {
  xIdentity,
  resolveEffectiveWeights,
  matchesDomains,
  normalizeDomains,
} from '@closure/media-research/research/searchBoostFusion';
import type { ToolHandler } from './types';

// ── Constants ──

const LIMIT_MIN = 1;
const LIMIT_MAX = 30;
const DEFAULT_LIMIT = 10;
const COMMUNITY_EXCERPT_MAX_CHARS = 2_000;
/** Bounded explicit query variants (child design: at most 3). */
const QUERIES_MAX = 3;

/** Module-level throttle + cache shared by default handler runs (D9). */
const defaultSearchGate = new EngineGate();
const defaultSearchCache = createSearchResultCache<SearchChainOutcome>();

/** Friendly labels for the all-fail summary + notes. */
export const ENGINE_FAILURE_LABELS: Record<EngineFailureReason, string> = {
  timeout: '请求超时',
  'anti-bot': '触发反爬/验证码拦截',
  empty: '无结果',
  http: 'HTTP 状态异常',
  network: '网络不可达/请求失败',
};

// ── Formatting (exported for tests) ──

/** Markdown hit list: numbered title+engine, URL, snippet + 检索日期 provenance (P24, R6). */
export function formatSearchOutput(query: string, hits: readonly SearchHit[]): string {
  const head = `「${query}」的 web 搜索结果（${hits.length} 条）：`;
  const blocks = hits.map((hit, i) => {
    const engineTag = hit.engines?.length ? hit.engines.join('+') : hit.engine;
    const lines = [`${i + 1}. **${hit.title}**（${engineTag}）`, `   ${hit.url}`];
    if (hit.snippet) lines.push(`   ${hit.snippet}`);
    return lines.join('\n');
  });
  // P24 (CR 2026-08-15): search results are a snapshot in time — the retrieval
  // date rides the header so the LLM can cite it alongside every hit.
  return [head, `检索日期: ${new Date().toISOString().slice(0, 10)}`, ...blocks].join('\n\n');
}

/** All-engine-failure summary: per-engine reason + actionable advice. */
export function formatAllFailOutput(
  query: string,
  failures: readonly { engine: string; reason: EngineFailureReason; detail: string }[],
  unattempted: readonly string[] = [],
): string {
  const lines = failures.map(
    (f) => `- ${f.engine}（${ENGINE_FAILURE_LABELS[f.reason]}）：${f.detail}`,
  );
  const unattemptedLine = unattempted.length
    ? [`- ${unattempted.join('、')}：本轮请求预算已耗尽，未实际调用（不是「无结果」）`]
    : [];
  return [
    `「${query}」搜索失败——所有搜索引擎均不可用：`,
    ...lines,
    ...unattemptedLine,
    '建议：检查网络/代理设置后重试；或在「设置 → 联网研究」中配置付费搜索 API（Tavily / 博查 / Brave / Exa / AnySearch）。',
  ].join('\n');
}

// ── X child: X-source output formatting (honest coverage/provenance) ──

function metricLine(post: XPost): string {
  const parts: string[] = [];
  if (post.likes !== undefined) parts.push(`赞 ${post.likes}`);
  if (post.reposts !== undefined) parts.push(`转 ${post.reposts}`);
  if (post.replies !== undefined) parts.push(`回 ${post.replies}`);
  if (post.views !== undefined) parts.push(`阅 ${post.views}`);
  return parts.length ? `（${parts.join(' · ')}）` : '（互动数据未知）';
}

/** X result block list with verified dates and provenance footer. */
export function formatXResultsOutput(query: string, outcome: XSearchOutcome): string {
  const blocks = outcome.items.map((item, i) => {
    if ('username' in item && 'recent_posts' in item) {
      const user = item;
      const profile = [
        `${i + 1}. **${user.username ? `@${user.username}` : 'X 用户（用户名未知）'}**（${user.name}）`,
        `   ${user.url}`,
      ];
      if (user.bio) profile.push(`   ${user.bio}`);
      const counts: string[] = [];
      if (user.followers !== undefined) counts.push(`粉丝 ${user.followers}`);
      if (user.following !== undefined) counts.push(`关注 ${user.following}`);
      if (counts.length) profile.push(`   ${counts.join(' · ')}`);
      if (user.created_at) profile.push(`   注册于 ${user.created_at.slice(0, 10)}`);
      if (user.recent_posts.length) {
        profile.push(
          `   近期帖子（${user.recent_posts.length} 条，匿名路线 timeline 为可选覆盖）：`,
        );
        for (const p of user.recent_posts.slice(0, 5)) {
          profile.push(
            `   - ${p.text.slice(0, COMMUNITY_EXCERPT_MAX_CHARS)}${p.text.length > COMMUNITY_EXCERPT_MAX_CHARS ? '…' : ''}（${p.url}）`,
          );
        }
      } else {
        profile.push(
          '   近期帖子：未取得（匿名 timeline 是可选的——读取失败不代表该用户没有发帖）。',
        );
      }
      return profile.join('\n');
    }
    const post = item as XPost;
    const lines = [
      `${i + 1}. **${post.author || (post.username ? `@${post.username}` : 'X 帖子')}**${metricLine(post)}`,
      `   ${post.url}`,
      `   ${post.text}`,
    ];
    if (post.created_at) lines.push(`   发布时间: ${post.created_at}`);
    return lines.join('\n');
  });
  const head = `「${query}」的 X 检索结果（${outcome.results} 条）：`;
  const provenance = [
    `路线: ${outcome.via}${outcome.anonymousRoute ? `（公开读取 ${outcome.anonymousRoute}）` : ''}${outcome.officialRoute ? `（官方 ${outcome.officialRoute}）` : ''} · 凭据: ${outcome.credential}`,
    `取得时间: ${outcome.retrievedAt}`,
    ...(outcome.cacheHit ? ['（缓存命中）'] : []),
  ];
  const notes = outcome.warnings.length ? ['', ...outcome.warnings.map((w) => `注：${w}`)] : [];
  if (outcome.note) notes.push(`注：${outcome.note}`);
  return [
    head,
    `检索日期: ${new Date().toISOString().slice(0, 10)}`,
    ...blocks,
    '',
    ...provenance,
    ...notes,
  ].join('\n\n');
}

/** X post → SearchHit projection for mixed web+X output (real URL, honest engine tags). */
export function xPostToSearchHit(post: XPost): SearchHit {
  return {
    title: `${post.author || post.username || 'X post'}: ${post.text.slice(0, 100)}`,
    url: post.url,
    snippet: post.text,
    engine: post.engines?.[0] ?? 'x-fallback',
    ...(post.engines?.length ? { engines: post.engines } : {}),
    ...(post.created_at ? { published: post.created_at } : {}),
  };
}

/** Hand-coerced params (no zod in this package — mirror wikiHandlers). */
export interface WebSearchParams {
  query?: string;
  limit?: number;
  queries?: string[];
  includeDomains?: string[];
  excludeDomains?: string[];
  ranking?: SearchBoostRanking;
  pool?: 'free' | 'api' | 'hybrid' | 'auto';
  /** X child: result source selection (default web). */
  source?: 'web' | 'x' | 'web+x' | 'reddit' | 'web+reddit';
  /** X search mode (source x / web+x; keyword/semantic join a mixed run). */
  xMode?: 'keyword' | 'semantic' | 'user';
  username?: string;
  fromDate?: string;
  toDate?: string;
  allowedXHandles?: string[];
  excludedXHandles?: string[];
  /** Reddit child: subreddit scopes (≤5). */
  subreddits?: string[];
}

/** A domain entry is usable when it host-normalizes to something non-empty (fusedSearch normalizeDomains parity). */
function usableDomain(value: string): boolean {
  const candidate = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    return (
      new URL(candidate).hostname.includes('.') ||
      /^\d+\.\d+\.\d+\.\d+$/.test(new URL(candidate).hostname)
    );
  } catch {
    return false;
  }
}

export function coerceSearchParams(params: Record<string, unknown>): WebSearchParams {
  const query = typeof params.query === 'string' ? params.query : undefined;
  let limit: number | undefined;
  if (typeof params.limit === 'number' && Number.isFinite(params.limit)) {
    limit = Math.min(Math.max(Math.round(params.limit), LIMIT_MIN), LIMIT_MAX);
  }
  const stringArray = (value: unknown, cap: number): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const items = value
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());
    return items.length > 0 ? items.slice(0, cap) : undefined;
  };
  const domainArray = (value: unknown): string[] | undefined => {
    const raw = stringArray(value, 10);
    // Invalid entries are DROPPED at the boundary — a garbage filter reaching
    // the fusion layer's normalizeDomains would surface as a phantom
    // engine-failure instead of an invalid-params story.
    const usable = raw?.filter(usableDomain);
    return usable?.length ? usable : undefined;
  };
  const ranking =
    params.ranking === 'balanced' || params.ranking === 'research' || params.ranking === 'fresh'
      ? params.ranking
      : undefined;
  const pool =
    params.pool === 'free' ||
    params.pool === 'api' ||
    params.pool === 'hybrid' ||
    params.pool === 'auto'
      ? params.pool
      : undefined;
  const source =
    params.source === 'x' ||
    params.source === 'web+x' ||
    params.source === 'reddit' ||
    params.source === 'web+reddit' ||
    params.source === 'web'
      ? params.source
      : undefined;
  const xMode =
    params.xMode === 'keyword' || params.xMode === 'semantic' || params.xMode === 'user'
      ? params.xMode
      : undefined;
  const handleArray = (value: unknown, _cap: number): string[] | undefined => {
    if (!Array.isArray(value) || !value.length) return undefined;
    return value.map((v) => (typeof v === 'string' ? v.trim().replace(/^@/, '') : ''));
  };
  return {
    query,
    limit,
    queries: stringArray(params.queries, QUERIES_MAX),
    includeDomains: domainArray(params.includeDomains),
    excludeDomains: domainArray(params.excludeDomains),
    ranking,
    pool,
    source,
    xMode,
    username:
      typeof params.username === 'string' && params.username.trim()
        ? params.username.trim().replace(/^@/, '')
        : undefined,
    fromDate: typeof params.fromDate === 'string' ? params.fromDate : undefined,
    toDate: typeof params.toDate === 'string' ? params.toDate : undefined,
    allowedXHandles: handleArray(params.allowedXHandles, 20),
    excludedXHandles: handleArray(params.excludedXHandles, 20),
    subreddits: Array.isArray(params.subreddits)
      ? params.subreddits.map((v) => (typeof v === 'string' ? v : ''))
      : params.subreddits === undefined
        ? undefined
        : [''],
  };
}

/** Reddit child: archive-result block list (honest archive provenance). */
export function formatRedditResultsOutput(query: string, outcome: RedditSearchOutcome): string {
  const blocks = outcome.items.map((post, i) => {
    const lines = [
      `${i + 1}. **${post.title}**（r/${post.subreddit}${post.score !== undefined ? ` · 归档得分 ${post.score}` : ''}）`,
      `   ${post.url}`,
    ];
    const markers: string[] = [];
    if (post.deletion.deletedLater) markers.push('后被删除（归档标记）');
    if (post.deletion.authorDeleted) markers.push('作者已删除');
    if (post.deletion.bodyRemoved) markers.push('正文被移除');
    else if (post.deletion.bodyDeleted) markers.push('正文已删除');
    if (markers.length) lines.push(`   [删除标记：${markers.join('；')}]`);
    if (post.archiveRetrievedAt) lines.push(`   归档取得: ${post.archiveRetrievedAt}`);
    if (post.archiveUpdatedAt) lines.push(`   归档更新: ${post.archiveUpdatedAt}`);
    if (post.text && post.text !== '[removed]' && post.text !== '[deleted]')
      lines.push(`   ${post.text.slice(0, COMMUNITY_EXCERPT_MAX_CHARS)}`);
    if (post.publishedAt) lines.push(`   发布时间: ${post.publishedAt}`);
    return lines.join('\n');
  });
  const provenance = [
    `路线: ${outcome.via === 'unavailable' ? '归档不可用（普通网页索引单独记录）' : `归档（Arctic Shift）· ${outcome.via === 'archive-listing-fallback' ? '范围时间线+本地排序（关键词查询被拒后回退）' : '范围关键词检索'}`}`,
    `范围: ${outcome.scopes.map((sc) => `r/${sc}`).join(', ') || '未确定'}${outcome.window.beforeUtc > 0 ? ` · 窗口: ${new Date(outcome.window.fromUtc * 1000).toISOString().slice(0, 10)} ~ ${new Date(outcome.window.beforeUtc * 1000).toISOString().slice(0, 10)}` : ' · 未执行归档查询'}`,
    `取得时间: ${outcome.fetchedAt} · 覆盖: ${outcome.coverage}${outcome.cacheHit ? ' · 缓存命中' : ''}`,
    `采样: ${outcome.collected} 条（${outcome.pagesRequested} 页，停止原因 ${outcome.stopReason}）——归档观测样本，非全 Reddit 实时结论`,
  ];
  const notes = outcome.warnings.map((w) => `注：${w}`);
  if (outcome.fallbackReason) notes.push(`注：${outcome.fallbackReason}`);
  if (outcome.boundaryNote) notes.push(`注：${outcome.boundaryNote}`);
  return [
    `「${query}」的 Reddit 归档检索结果（${outcome.items.length} 条）：`,
    `检索日期: ${new Date().toISOString().slice(0, 10)}`,
    ...blocks,
    '',
    ...provenance,
    ...notes,
  ].join('\n\n');
}

/** Reddit post → SearchHit projection (real permalink; archive engine tag). */
export function redditPostToSearchHit(post: RedditPostEvidence): SearchHit {
  return {
    title: post.title,
    url: post.url,
    snippet: post.text ? post.text.slice(0, COMMUNITY_EXCERPT_MAX_CHARS) : '',
    engine: 'reddit-archive',
    ...(post.publishedAt ? { published: post.publishedAt } : {}),
  };
}

/** Rank Web and archive observations together before selecting retained contributors. */
export function mergeRedditSearchResults(
  web: readonly PublicFusedRow[],
  posts: readonly RedditPostEvidence[],
  query: string,
  ranking: SearchBoostRanking,
  limit: number,
): { rows: PublicFusedRow[]; contributionWeights: Record<string, number> } {
  const webInputs: MergedInput[] = web.flatMap((raw) => {
    const row = maskRedditIndexHit(raw);
    const normalized = normalizeSearchHit(row);
    if (!normalized) return [];
    return [
      {
        ...normalized,
        engines: [...row.engines],
        engineRanks: { ...row.engineRanks },
        provenance: row.provenance.map((entry) => maskRedditIndexHit({ ...entry })),
      },
    ];
  });
  const grouped = new Map<string, MergedCandidate>();
  const key = (url: string) => {
    const id = redditPermalinkIdentity(url);
    return id ? `reddit:${id.kind}:${id.commentId ?? id.postId}` : resultKey({ url });
  };
  for (const row of mergeFusedCandidates(webInputs, query)) {
    const prior = grouped.get(key(row.url));
    if (prior) {
      for (const [engine, rank] of Object.entries(row.engineRanks))
        prior.engineRanks[engine] = Math.min(prior.engineRanks[engine] ?? Infinity, rank);
      prior.engines = Object.keys(prior.engineRanks);
      prior.provenance.push(...row.provenance);
    } else grouped.set(key(row.url), row);
  }
  posts.forEach((post, index) => {
    const normalized = normalizeSearchHit({
      title: post.title,
      url: post.url,
      snippet: post.text.slice(0, COMMUNITY_EXCERPT_MAX_CHARS),
      published: post.publishedAt,
    });
    if (!normalized) return;
    const prior = grouped.get(key(post.url));
    const engineRanks = { ...prior?.engineRanks, 'reddit-archive': index + 1 };
    grouped.set(key(post.url), {
      ...normalized,
      dateStatus: 'known',
      engineRanks,
      engines: Object.keys(engineRanks),
      provenance: [
        ...(prior?.provenance ?? []),
        {
          engine: 'reddit-archive',
          rank: index + 1,
          variant: 'reddit-archive',
          url: post.url,
          title: post.title,
          snippet: normalized.snippet,
          published: post.publishedAt,
        },
      ],
    });
  });
  const engines = [...new Set([...grouped.values()].flatMap((row) => row.engines))];
  // No calibrated archive prior exists; use a neutral1.0 alongside the actual
  // web ranking weights. This is a rank weight, not an enforced source share.
  const weights = {
    ...resolveEffectiveWeights(engines, ranking),
    ...(posts.length ? { 'reddit-archive': 1 } : {}),
  };
  const candidates = [...grouped.values()];
  const singleRedditSite =
    candidates.length > 0 && candidates.every((row) => redditPermalinkIdentity(row.url));
  const rows = selectDiverse(rankFusedRows(candidates, query, null, weights), {
    limit,
    ...(singleRedditSite ? { includeDomains: ['reddit.com'] } : {}),
  }).results.map(publicFusedRow);
  const retained = new Set(rows.flatMap((row) => row.engines));
  return {
    rows,
    contributionWeights: Object.fromEntries(
      Object.entries(weights).filter(([engine, weight]) => retained.has(engine) && weight > 0),
    ),
  };
}

// ── Search core（E10.4 W2 自 handler 提取的复用缝——web_search 与 materials:search-online
//    两消费站；gate/cache 共用模块级单例，同 query 跨通道命中同一缓存）──

export interface WebSearchCoreDeps {
  /** Config loader (default: sidecar readSearchConfig, never throws). */
  loadConfig?: () => SearchConfig;
  /** localhost SearXNG probe (default: probeSearxngLocalhost). */
  probe?: (signal: AbortSignal) => Promise<boolean>;
  /** Fetcher seam for sequential adapters (tests inject fixtures). */
  fetcher?: EngineFetcher;
  /** Inner transport seam for the fusion path (tests inject fixtures). */
  innerFetch?: SearchBoostInnerFetch;
  /** Per-host throttle gate (tests pass a zero-interval gate). */
  gate?: EngineGate;
  /** Same-query cache (tests inject a deterministic-now cache). */
  cache?: LruTtlCache<SearchChainOutcome>;
  /** X runner seam (tests inject fixtures; default: the real X runner). */
  xSearch?: typeof runXSearch;
  /** Reddit runner seam (tests inject fixtures; default: the real Reddit runner). */
  redditSearch?: typeof runRedditSearch;
}

export interface WebSearchCoreResult {
  outcome: SearchChainOutcome;
  /** Built adapter chain（sequential 路径；fusion 路径为空数组）。 */
  adapters: EngineAdapter[];
  /** Which production path ran. */
  mode: 'fusion' | 'sequential';
}

/** Fusion-path request opts (sequential path ignores them — legacy semantics). */
export interface WebSearchCoreOpts {
  queries?: string[];
  includeDomains?: string[];
  excludeDomains?: string[];
  ranking?: SearchBoostRanking;
  pool?: 'free' | 'api' | 'hybrid' | 'auto';
  /** Final result count — also the fusion selection limit (1–10). */
  limit?: number;
}

/** web_search 核心：配置读取 → 顺序链 / SearchBoost 融合（never-throws）。 */
export async function runWebSearchCore(
  query: string,
  signal: AbortSignal,
  deps: WebSearchCoreDeps = {},
  opts: WebSearchCoreOpts = {},
): Promise<WebSearchCoreResult> {
  const loadConfig = deps.loadConfig ?? readSearchConfig;
  const gate = deps.gate ?? defaultSearchGate;
  const cache = deps.cache ?? defaultSearchCache;

  let config: SearchConfig;
  try {
    config = loadConfig();
  } catch {
    config = { ...DEFAULT_SEARCH_CONFIG };
  }

  if (config.engineOrder) {
    // EXPLICIT order = the user's selected sequential fallback list.
    const rawAdapters = buildEngineAdapters(config, {
      fetcher: deps.fetcher,
      innerFetch: deps.innerFetch,
    });
    const disabledFree = new Set(
      (config.disabledFreeEngines ?? [])
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim()),
    );
    const adapters =
      disabledFree.size > 0
        ? rawAdapters.filter((a) => !(a.kind === 'builtin' && disabledFree.has(a.id)))
        : rawAdapters;
    const outcome = await runSearchChain(query, config, { adapters, gate, cache, signal });
    return { outcome, adapters, mode: 'sequential' };
  }

  // ABSENT order = automatic fusion (distinguishable from a materialized list).
  const outcome = await runSearchBoostFusion(
    {
      query,
      ...(opts.queries?.length ? { queries: opts.queries } : {}),
      ...(opts.includeDomains?.length ? { includeDomains: opts.includeDomains } : {}),
      ...(opts.excludeDomains?.length ? { excludeDomains: opts.excludeDomains } : {}),
      ...(opts.ranking ? { ranking: opts.ranking } : {}),
      ...(opts.pool ? { pool: opts.pool } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
    {
      loadConfig: () => config,
      gate,
      cache,
      innerFetch: deps.innerFetch,
      signal,
    },
  );
  return { outcome, adapters: [], mode: 'fusion' };
}

// ── Handler ──

export type WebSearchHandlerDeps = WebSearchCoreDeps;

export function createWebSearchHandler(deps: WebSearchHandlerDeps = {}): ToolHandler {
  const gate = deps.gate ?? defaultSearchGate;
  const cache = deps.cache ?? defaultSearchCache;
  const xSearchFn = deps.xSearch ?? runXSearch;
  const redditSearchFn = deps.redditSearch ?? runRedditSearch;

  return async ({ params, abort, projectDir, readContext, sessionId }) => {
    const allowAdult = resolveToolTrackAllowAdult(projectDir, readContext, sessionId);
    const scopedCache = partitionCacheByTrack(cache, allowAdult);
    const coerced = coerceSearchParams(params);
    const query = coerced.query?.trim();
    if (!query) {
      return {
        title: 'web_search',
        output: '搜索参数无效，请提供搜索词（query 字符串）。',
        metadata: { count: 0, hits: [], failures: [] },
      };
    }
    const limit = coerced.limit ?? DEFAULT_LIMIT;

    // ── X child: X-source and mixed Web+X runs ──
    if (coerced.source === 'x' || coerced.source === 'web+x') {
      const xMode = coerced.xMode ?? 'keyword';
      const xQuery =
        xMode === 'user' ? (coerced.username ?? coerced.query?.trim()) : coerced.query?.trim();
      if (!xQuery) {
        return {
          title: `web_search: ${query?.slice(0, 40) ?? 'x'}`,
          output: `X 检索参数无效：${xMode === 'user' ? 'user 模式需要 username（或 query 作为用户名）' : '需要搜索词（query）'}。`,
          metadata: { count: 0, hits: [], failures: [], source: coerced.source },
        };
      }
      if (coerced.allowedXHandles?.length && coerced.excludedXHandles?.length) {
        return {
          title: `web_search: ${xQuery.slice(0, 40)}`,
          output: 'allowedXHandles 与 excludedXHandles 互斥——只能提供其中一个名单。',
          metadata: { count: 0, hits: [], failures: [], source: coerced.source },
        };
      }
      try {
        for (const field of ['username', 'fromDate', 'toDate'])
          if (params[field] !== undefined && typeof params[field] !== 'string')
            throw new Error('invalid X parameter');
        for (const field of ['allowedXHandles', 'excludedXHandles'])
          if (params[field] !== undefined && !Array.isArray(params[field]))
            throw new Error('invalid X handles');
        createXPipeline({
          type: xMode,
          query: xQuery,
          username: coerced.username ?? (xMode === 'user' ? xQuery : undefined),
          from_date: coerced.fromDate,
          to_date: coerced.toDate,
          allowed_x_handles: coerced.allowedXHandles,
          excluded_x_handles: coerced.excludedXHandles,
        });
        const includeDomains = normalizeDomains(coerced.includeDomains);
        const excludeDomains = normalizeDomains(coerced.excludeDomains);
        const keepDomain = (item: { url: string }) =>
          matchesDomains(item.url, includeDomains, excludeDomains);
        if (coerced.source === 'x') {
          const unfiltered = await xSearchFn(
            {
              type: xMode,
              ...(xMode !== 'user' ? { query: xQuery } : {}),
              ...(coerced.username || xMode === 'user'
                ? { username: coerced.username ?? xQuery }
                : {}),
              limit,
              ...(coerced.fromDate ? { from_date: coerced.fromDate } : {}),
              ...(coerced.toDate ? { to_date: coerced.toDate } : {}),
              ...(coerced.allowedXHandles?.length
                ? { allowed_x_handles: coerced.allowedXHandles }
                : {}),
              ...(coerced.excludedXHandles?.length
                ? { excluded_x_handles: coerced.excludedXHandles }
                : {}),
            },
            {
              loadConfig: () => loadConfigSafe(deps.loadConfig),
              signal: abort,
              innerFetch: deps.innerFetch,
            },
          );
          const items = unfiltered.items.filter(keepDomain);
          const outcome = { ...unfiltered, items, results: items.length };
          return {
            title: `web_search: ${xQuery.slice(0, 40)}`,
            output:
              outcome.results > 0
                ? formatXResultsOutput(xQuery, outcome)
                : `「${xQuery}」的 X 检索没有取得结果。\n${[...outcome.warnings, outcome.note]
                    .filter(Boolean)
                    .map((w) => `注：${w}`)
                    .join('\n')}`,
            metadata: {
              query: xQuery,
              count: outcome.results,
              hits: outcome.items.map((item) =>
                'recent_posts' in item
                  ? {
                      title: item.username ? `@${item.username}` : 'X 用户（用户名未知）',
                      url: item.url,
                      snippet: item.bio,
                      engine: 'x-profile',
                    }
                  : xPostToSearchHit(item),
              ),
              source: 'x',
              via: outcome.via,
              credential: outcome.credential,
              officialRoute: outcome.officialRoute,
              anonymousRoute: outcome.anonymousRoute,
              retrievedAt: outcome.retrievedAt,
              warnings: outcome.warnings,
              partial: outcome.partial,
              cacheHit: outcome.cacheHit,
              coverage: outcome.coverage,
              usage: outcome.usage,
              officialAttempts: outcome.officialAttempts,
              discovery: outcome.discovery,
              cancelled: outcome.cancelled,
            },
          };
        }
        // Mixed Web+X: ONE shared bounds across the web fusion and every X
        // branch — 45 s / concurrency 3 / 24 physical HTTP calls run-global.
        const mixedBounds = createSearchBoostRunBounds({
          groupDeadlineMs: X_RUN_DEADLINE_MS,
          httpBudget: X_RUN_HTTP_BUDGET,
          gate: new EngineGate(),
          allowlist: [],
          signal: abort,
        });
        const webReq = {
          query,
          ...(coerced.queries?.length ? { queries: coerced.queries } : {}),
          ...(coerced.includeDomains?.length ? { includeDomains: coerced.includeDomains } : {}),
          ...(coerced.excludeDomains?.length ? { excludeDomains: coerced.excludeDomains } : {}),
          ...(coerced.ranking ? { ranking: coerced.ranking } : {}),
          ...(coerced.pool ? { pool: coerced.pool } : {}),
          limit,
        };
        const [webDetail, xOutcome] = await Promise.all([
          runSearchBoostFusionRows(webReq, {
            loadConfig: () => loadConfigSafe(deps.loadConfig),
            signal: abort,
            innerFetch: deps.innerFetch,
            sharedBounds: mixedBounds,
          }),
          xSearchFn(
            {
              type: xMode,
              ...(xMode !== 'user' ? { query: xQuery } : {}),
              ...(coerced.username || xMode === 'user'
                ? { username: coerced.username ?? xQuery }
                : {}),
              limit,
              ...(coerced.fromDate ? { from_date: coerced.fromDate } : {}),
              ...(coerced.toDate ? { to_date: coerced.toDate } : {}),
              ...(coerced.allowedXHandles?.length
                ? { allowed_x_handles: coerced.allowedXHandles }
                : {}),
              ...(coerced.excludedXHandles?.length
                ? { excluded_x_handles: coerced.excludedXHandles }
                : {}),
            },
            {
              loadConfig: () => loadConfigSafe(deps.loadConfig),
              signal: abort,
              innerFetch: deps.innerFetch,
              bounds: mixedBounds,
            },
          ),
        ]);
        const xPosts = xOutcome.items.filter(
          (i): i is XPost => 'url' in i && xIdentity(String(i.url)).id !== undefined,
        );
        const merged = mergeCommunityResults(webDetail.rows, xPosts, {
          query: query ?? xQuery,
          recency: null,
          effectiveWeights: resolveEffectiveWeights(
            [
              ...new Set([
                ...webDetail.rows.flatMap((row) => row.engines),
                ...xPosts.flatMap((post) => post.engines ?? []),
              ]),
            ],
            coerced.ranking ?? 'balanced',
          ),
          xArgs: {
            type: xMode,
            ...(xMode !== 'user' ? { query: xQuery } : {}),
            ...(coerced.username || xMode === 'user'
              ? { username: coerced.username ?? xQuery }
              : {}),
            ...(coerced.fromDate ? { from_date: coerced.fromDate } : {}),
            ...(coerced.toDate ? { to_date: coerced.toDate } : {}),
            ...(coerced.allowedXHandles?.length
              ? { allowed_x_handles: coerced.allowedXHandles }
              : {}),
            ...(coerced.excludedXHandles?.length
              ? { excluded_x_handles: coerced.excludedXHandles }
              : {}),
          },
        });
        const profileHits: SearchHit[] = xOutcome.items
          .filter((item) => 'recent_posts' in item)
          .map((user) => ({
            title: user.username ? `@${user.username}` : 'X 用户（用户名未知）',
            url: user.url,
            snippet: 'bio' in user ? user.bio : '',
            engine: 'x-profile',
          }));
        const hits: SearchHit[] = [
          ...profileHits,
          ...merged.results.map((row) => ({
            title: row.title,
            url: row.url,
            snippet: row.snippet,
            engine: row.engines[0] ?? 'web',
            ...(row.engines.length > 1 ? { engines: row.engines } : {}),
            ...(row.published ? { published: row.published } : {}),
          })),
        ]
          .filter(keepDomain)
          .slice(0, limit);
        const retainedUrls = new Set(hits.map((hit) => hit.url));
        const contributors = new Set(
          merged.results.filter((row) => retainedUrls.has(row.url)).flatMap((row) => row.engines),
        );
        const contributionWeights = Object.fromEntries(
          Object.entries(merged.contributionWeights).filter(([engine]) => contributors.has(engine)),
        );
        const notes = [
          ...xOutcome.warnings.map((w) => `注：${w}`),
          ...(webDetail.outcome.warnings ?? []).map((w) => `注：${w}`),
          ...(merged.note ? [`注：${merged.note}`] : []),
          ...(xOutcome.note ? [`注：${xOutcome.note}`] : []),
          `X 路线: ${xOutcome.via}${xOutcome.officialRoute ? `（${xOutcome.officialRoute}）` : ''}；取得时间: ${xOutcome.retrievedAt}`,
        ];
        const output = hits.length
          ? `${formatSearchOutput(query ?? xQuery, hits)}${notes.length ? `\n\n${notes.join('\n\n')}` : ''}`
          : `「${query ?? xQuery}」混合检索没有取得结果。\n${notes.join('\n')}`;
        return {
          title: `web_search: ${(query ?? xQuery).slice(0, 40)}`,
          output,
          metadata: {
            query: query ?? xQuery,
            count: hits.length,
            hits,
            failures: webDetail.outcome.failures,
            engines: webDetail.outcome.engines ?? [],
            source: 'web+x',
            xVia: xOutcome.via,
            xAnonymousRoute: xOutcome.anonymousRoute,
            xCredential: xOutcome.credential,
            xRetrievedAt: xOutcome.retrievedAt,
            contributionWeights,
            warnings: [...xOutcome.warnings, ...(webDetail.outcome.warnings ?? [])],
            partial: {
              ...xOutcome.partial,
              ...(webDetail.outcome.failures.length || webDetail.outcome.unattempted?.length
                ? { web: '部分网页来源失败或未能调用。' }
                : {}),
            },
            usage: xOutcome.usage,
            officialAttempts: xOutcome.officialAttempts,
            discovery: xOutcome.discovery,
            coverage: xOutcome.coverage,
            cancelled: abort.aborted || xOutcome.cancelled || webDetail.outcome.cancelled,
          },
        };
      } catch {
        getLogger().warn({ error: 'x-route-failed' }, 'web_search: X route failed');
        return {
          title: `web_search: ${xQuery.slice(0, 40)}`,
          output: 'X 检索未能完成。请检查日期、用户名和互斥名单参数，或稍后重试。',
          metadata: { count: 0, hits: [], failures: [], source: coerced.source },
        };
      }
    }

    // Reddit sources share one 30s/10-call envelope with scope discovery and
    // mixed web fusion. Off mode keeps ordinary domain-filtered Web indexing.
    if (coerced.source === 'reddit' || coerced.source === 'web+reddit') {
      const bounds = createSearchBoostRunBounds({
        groupDeadlineMs: REDDIT_OP_DEADLINE_MS,
        httpBudget: REDDIT_OP_HTTP_BUDGET,
        gate,
        signal: abort,
      });
      const configLoad = () => loadConfigSafe(deps.loadConfig);
      const keep = (hit: { url: string }) =>
        matchesDomains(
          hit.url,
          normalizeDomains(coerced.includeDomains),
          normalizeDomains(coerced.excludeDomains),
        );
      try {
        const enabled = configLoad().redditArchiveEnabled === true;
        const webFilters =
          coerced.source === 'reddit' && !enabled ? validateRedditSearchWindow(coerced) : null;
        const runWeb = (q: string, shared = bounds) =>
          runSearchBoostFusionRows(
            {
              query: q,
              queries: coerced.queries,
              includeDomains: coerced.includeDomains,
              excludeDomains: coerced.excludeDomains,
              ranking: coerced.ranking,
              pool: coerced.pool,
              limit,
            },
            {
              loadConfig: configLoad,
              signal: abort,
              innerFetch: deps.innerFetch,
              sharedBounds: shared,
            },
          );
        const redditPromise = redditSearchFn(
          {
            query,
            subreddits: coerced.subreddits,
            fromDate: coerced.fromDate,
            toDate: coerced.toDate,
            limit,
          },
          {
            loadConfig: configLoad,
            signal: abort,
            innerFetch: deps.innerFetch,
            bounds,
            webSearch: async (q, shared) =>
              (
                await runSearchBoostFusionRows(
                  { query: q, pool: 'free', limit: 10 },
                  {
                    loadConfig: configLoad,
                    signal: abort,
                    innerFetch: deps.innerFetch,
                    sharedBounds: shared,
                  },
                )
              ).outcome.hits,
          },
        );
        const webPromise =
          coerced.source === 'web+reddit' || !enabled
            ? runWeb(coerced.source === 'reddit' ? `${query} site:reddit.com` : query)
            : Promise.resolve(null);
        const [archive, web] = await Promise.all([redditPromise, webPromise]);
        // The Web branch can outlive the archive result. Recheck consent and
        // deletion knowledge at publication, including the detailed metadata.
        const reddit = refreshRedditSearchOutcome(archive, configLoad());
        let scopeRejected = 0;
        let dateRejected = 0;
        let dateUnknown = 0;
        const webRows = (web?.rows ?? []).filter((row) => {
          if (!keep(row)) return false;
          if (!webFilters) return true;
          const id = redditPermalinkIdentity(row.url);
          if (!id || (webFilters.scopes.length && !webFilters.scopes.includes(id.subreddit))) {
            scopeRejected++;
            return false;
          }
          if (coerced.fromDate || coerced.toDate) {
            const published = Date.parse(row.published ?? '');
            if (row.dateStatus !== 'known' || !Number.isFinite(published)) {
              dateUnknown++;
              return false;
            }
            if (published < webFilters.start * 1000 || published >= webFilters.end * 1000) {
              dateRejected++;
              return false;
            }
          }
          return true;
        });
        const merged = mergeRedditSearchResults(
          webRows,
          reddit.items.filter(keep),
          query,
          coerced.ranking ?? 'balanced',
          limit,
        );
        const selected: SearchHit[] = merged.rows.map((row) => ({
          title: row.title,
          url: row.url,
          snippet: row.snippet,
          engine: row.engines[0] ?? 'web',
          engines: row.engines,
          ...(row.published ? { published: row.published } : {}),
        }));
        const retained = new Set(
          merged.rows
            .filter((row) => row.engines.includes('reddit-archive'))
            .map((row) => redditPermalinkIdentity(row.url)?.postId),
        );
        const retainedReddit = {
          ...reddit,
          items: reddit.items.filter((post) => retained.has(post.id)),
        };
        const notes = [
          ...reddit.warnings,
          ...(web?.outcome.warnings ?? []),
          ...(reddit.fallbackReason ? [reddit.fallbackReason] : []),
          ...(reddit.boundaryNote ? [reddit.boundaryNote] : []),
          ...(scopeRejected
            ? [`普通 Reddit 网页索引有 ${scopeRejected} 条结果不属于已核验的请求子版范围，已省略。`]
            : []),
          ...(dateRejected
            ? [`普通 Reddit 网页索引有 ${dateRejected} 条结果在请求日期窗口之外，已省略。`]
            : []),
          ...(dateUnknown
            ? [
                `普通 Reddit 网页索引有 ${dateUnknown} 条结果的发布日期缺失或冲突，无法验证日期过滤，已省略（partial）。`,
              ]
            : []),
        ];
        return {
          title: `web_search: ${query.slice(0, 40)}`,
          output: `${selected.length ? formatSearchOutput(query, selected) : '本轮未取得结果；空样本不证明没有讨论。'}\n\n${formatRedditResultsOutput(query, retainedReddit)}\n${notes.join('\n')}`,
          metadata: {
            query,
            count: selected.length,
            hits: selected,
            source: coerced.source,
            via: reddit.via,
            reddit: retainedReddit,
            contributionWeights: merged.contributionWeights,
            rankedRows: merged.rows,
            webFallback: webFilters
              ? {
                  scopeRejected,
                  dateRejected,
                  dateUnknown,
                  partial: dateUnknown > 0,
                  window: { fromUtc: webFilters.start, beforeUtc: webFilters.end },
                }
              : undefined,
            failures: web?.outcome.failures ?? [],
            unattempted: web?.outcome.unattempted ?? [],
            warnings: notes,
            mode: web?.outcome.mode ?? (web ? 'fusion' : 'archive'),
            cancelled: abort.aborted || reddit.cancelled || web?.outcome.cancelled === true,
          },
        };
      } catch {
        return {
          title: `web_search: ${query.slice(0, 40)}`,
          output: 'Reddit 检索未能完成；可稍后重试普通网页搜索。',
          metadata: { count: 0, hits: [], source: coerced.source, cancelled: abort.aborted },
        };
      }
    }

    try {
      const { outcome, adapters, mode } = await runWebSearchCore(
        query,
        abort,
        { ...deps, gate, cache: scopedCache },
        {
          queries: coerced.queries,
          includeDomains: coerced.includeDomains,
          excludeDomains: coerced.excludeDomains,
          ranking: coerced.ranking,
          pool: coerced.pool,
          limit,
        },
      );

      if (outcome.cancelled)
        return {
          title: `web_search: ${query.slice(0, 40)}`,
          output: `「${query}」搜索已取消。`,
          metadata: {
            query,
            count: 0,
            hits: [],
            failures: outcome.failures,
            engines: outcome.engines ?? [],
            cancelled: true,
          },
        };

      if (mode === 'sequential' && adapters.length === 0)
        return {
          title: `web_search: ${query.slice(0, 40)}`,
          output:
            '当前搜索引擎链为空（配置的引擎均未启用）。请在「设置 → 联网研究」中启用引擎或配置付费搜索 API（Tavily / 博查 / Brave / Exa / AnySearch）。',
          metadata: { query, count: 0, hits: [], failures: [], engines: [] },
        };

      const rawHits = outcome.hits.slice(0, limit).map(maskRedditIndexHit);
      const hits = allowAdult
        ? rawHits
        : rawHits.filter(
            (h) =>
              !isWebContentBlockedForTrack({
                allowAdult: false,
                url: h.url,
                title: h.title,
                text: h.snippet,
              }),
          );
      const unattempted = outcome.unattempted ?? [];
      let output: string;
      if (hits.length > 0) {
        output = formatSearchOutput(query, hits);
        const notes: string[] = [];
        if (outcome.failures.length > 0)
          notes.push(
            `注：以下引擎已自动跳过——${outcome.failures.map((f) => `${f.engine}（${ENGINE_FAILURE_LABELS[f.reason]}）`).join('、')}。`,
          );
        if (unattempted.length > 0)
          notes.push(`注：${unattempted.join('、')} 因本轮请求预算耗尽未实际调用。`);
        if (outcome.warnings?.length) notes.push(...outcome.warnings);
        if (notes.length > 0) output += `\n\n${notes.join('\n\n')}`;
      } else {
        output = formatAllFailOutput(query, outcome.failures, unattempted);
        if (outcome.failures.length > 0)
          emitRuntimeIncident({
            subsystem: 'web-search',
            category: 'degraded',
            tier: 'C',
            dedupeKey: 'web-search:all-failed',
            title: '联网搜索全引擎失败',
            summary: outcome.failures.map((f) => `${f.engine}:${f.reason}`).join('；'),
          });
        if (outcome.warnings?.length) output += `\n${outcome.warnings.join('\n')}`;
      }

      return {
        title: `web_search: ${query.slice(0, 40)}`,
        output,
        metadata: {
          query,
          count: hits.length,
          hits,
          failures: outcome.failures,
          engine: outcome.engine,
          engines: mode === 'fusion' ? (outcome.engines ?? []) : adapters.map((a) => a.id),
          unattempted,
          fromCache: outcome.fromCache ?? false,
          mode,
          variants: outcome.variants,
          warnings: outcome.warnings,
        },
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      getLogger().warn({ err: errMsg, query }, 'web_search: unexpected failure');
      emitRuntimeIncident({
        subsystem: 'web-search',
        category: 'degraded',
        tier: 'C',
        dedupeKey: 'web-search:unexpected',
        title: '联网搜索执行失败',
        summary: errMsg,
        errorMessage: errMsg,
      });
      return {
        title: `web_search: ${query.slice(0, 40)}`,
        output: `「${query}」搜索失败：${errMsg}。请稍后重试，或检查网络/代理设置。`,
        metadata: { query, count: 0, hits: [], failures: [] },
      };
    }
  };
}

/** Default handler wired into toolExecution (id aligns with the agent-side remoteToolProxy registration in agent/src/tool/builtin.ts). */
export const webSearchHandler: ToolHandler = createWebSearchHandler();

/** Config load with honest default fallback (X paths; never throws). */
function loadConfigSafe(loadConfig?: () => SearchConfig): SearchConfig {
  try {
    return (loadConfig ?? readSearchConfig)();
  } catch {
    return { ...DEFAULT_SEARCH_CONFIG };
  }
}
