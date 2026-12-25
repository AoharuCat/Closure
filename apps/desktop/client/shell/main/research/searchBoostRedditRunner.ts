/** Bounded Reddit research. Collection/ranking adapts SearchBoost beta2's MIT
 * collector (db746603); host transport, comments and deletion rules are Closure
 * code. No code/assets/prompts from the unlicensed reference repositories. */
import { DEFAULT_SEARCH_CONFIG, type SearchConfig } from '@closure/shared-contracts';
import { EngineGate, LruTtlCache } from '@closure/shell-core/research/netGuard';
import { readSearchConfig } from './searchConfig';
import { netFetch } from './netFetch';
import {
  createSearchBoostRunBounds,
  searchBoostHttp,
  SearchBoostTransportError,
  type SearchBoostInnerFetch,
  type SearchBoostRunBounds,
} from './searchBoostTransport';
import { pageContextTokenForUrl } from './searchBoostPageService';
import {
  archiveGetJson,
  RedditArchiveError,
  REDDIT_ARCHIVE_BASE,
  REDDIT_OP_DEADLINE_MS,
  REDDIT_OP_HTTP_BUDGET,
  type ArchiveContext,
} from './searchBoostRedditArchive';
import {
  assembleRedditThread,
  REDDIT_MAX_ASSEMBLY_COMMENTS,
  isRedditWebUrl,
  normalizeArchiveComment,
  normalizeArchivePost,
  normalizeMoreNode,
  redditPermalinkIdentity,
  renderCommentMarkdown,
  validSubreddit,
  type RedditCommentEvidence,
  type RedditPostEvidence,
  type RedditMoreNode,
  type RedditDeletionState,
  type RedditThreadCoverage,
} from './searchBoostRedditModel';
export { REDDIT_OP_DEADLINE_MS, REDDIT_OP_HTTP_BUDGET } from './searchBoostRedditArchive';

export const REDDIT_DEFAULT_COMMENT_LIMIT = 50;
export const REDDIT_MAX_COMMENT_LIMIT = 200;
export const REDDIT_MAX_EXPANSION_REQUESTS = 4;
const gate = new EngineGate();
let searches = new LruTtlCache<RedditSearchOutcome>(600_000, 16);
let reads = new LruTtlCache<RedditReadOutcome>(600_000, 16);
// Known deletions override every older cache and late in-flight observation.
// A full ledger fails closed; forgetting a tombstone would reopen ordinary
// page/index caches and older in-flight evidence that this module does not own.
const deletions = new Map<string, RedditDeletionState>();
const affectedThreads = new Set<string>();
let deletionGeneration = 0;
let deletionLedgerSaturated = false;
const DELETION_CAPACITY_NOTE =
  '删除状态记录已达安全容量，无法确认内容的当前删除状态；暂不返回旧正文或身份（不代表该内容已删除）。';

export interface RedditSearchRequest {
  query: string;
  subreddits?: readonly string[];
  fromDate?: string;
  toDate?: string;
  limit?: number;
  maxPages?: number;
}
export interface RedditSearchOutcome {
  items: RedditPostEvidence[];
  via: 'archive' | 'archive-listing-fallback' | 'unavailable';
  retrievalMode: 'archive';
  discovery: 'explicit' | 'web-index';
  scopes: string[];
  window: { fromUtc: number; beforeUtc: number };
  pagesRequested: number;
  collected: number;
  stopReason: string;
  coverage: 'unknown' | 'partial';
  fetchedAt: string;
  cacheHit: boolean;
  warnings: string[];
  fallbackReason?: string;
  boundaryNote?: string;
  cancelled?: boolean;
}
export interface RedditSearchDeps {
  loadConfig?: () => SearchConfig;
  innerFetch?: SearchBoostInnerFetch;
  signal?: AbortSignal;
  bounds?: SearchBoostRunBounds;
  gate?: EngineGate;
  httpBudget?: number;
  deadlineMs?: number;
  contextToken?: () => Promise<string | null>;
  /** Caller must use the supplied shared bounds for discovery. */
  webSearch?: (query: string, bounds: SearchBoostRunBounds) => Promise<{ url?: string }[]>;
}
export interface RedditReadOutcome {
  kind: 'post' | 'comment';
  url: string;
  via: 'archive' | 'unavailable';
  post: RedditPostEvidence | null;
  comments: RedditCommentEvidence[];
  coverage: RedditThreadCoverage;
  fetchedAt: string;
  cacheHit: boolean;
  warnings: string[];
  expansionRequests: number;
  cancelled?: boolean;
  stopReason?: string;
  timedOut?: boolean;
  unavailableReason?: 'disabled' | 'deletion-capacity';
}
export interface RedditReadDeps extends Omit<RedditSearchDeps, 'webSearch'> {
  commentLimit?: number;
}

export function redditArchiveEnabledIn(config: SearchConfig): boolean {
  return config.redditArchiveEnabled === true;
}
function configOf(deps: RedditSearchDeps): SearchConfig {
  try {
    return (deps.loadConfig ?? readSearchConfig)();
  } catch {
    return { ...DEFAULT_SEARCH_CONFIG };
  }
}
function boundedInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > max)
    throw new Error(`参数必须是 1–${max} 的整数。`);
  return value;
}
function dateSec(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('日期须为 YYYY-MM-DD。');
  const time = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value)
    throw new Error('日期无效。');
  return time / 1000;
}
export function validateRedditSearchWindow(
  req: Pick<RedditSearchRequest, 'subreddits' | 'fromDate' | 'toDate'>,
): { scopes: string[]; start: number; end: number } {
  if (req.subreddits !== undefined && (!Array.isArray(req.subreddits) || req.subreddits.length > 5))
    throw new Error('最多提供 5 个 subreddit。');
  const scopes: string[] = [];
  for (const value of req.subreddits ?? []) {
    const scope =
      typeof value === 'string'
        ? value
            .trim()
            .replace(/^\/?r\//i, '')
            .toLowerCase()
        : '';
    if (!validSubreddit(scope)) throw new Error('subreddit 名称无效。');
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  const end = dateSec(req.toDate, Math.floor(Date.now() / 86_400_000) * 86_400 + 86_400);
  const start = dateSec(req.fromDate, end - 30 * 86_400);
  if (start >= end) throw new Error('fromDate 必须早于 toDate。');
  return { scopes, start, end };
}
function failureKind(err: unknown): string {
  return err instanceof RedditArchiveError
    ? err.kind
    : err instanceof SearchBoostTransportError
      ? err.failure
      : 'network';
}
function failureNote(err: unknown): string {
  return err instanceof RedditArchiveError
    ? err.message
    : `归档读取未完成（${failureKind(err)}）；保留已取得样本，覆盖未知。`;
}
function operation(
  deps: RedditSearchDeps,
): ArchiveContext & { bounds: SearchBoostRunBounds; close(): void } {
  const controller = new AbortController();
  const duration = Math.min(
    Math.max(1, deps.deadlineMs ?? REDDIT_OP_DEADLINE_MS),
    REDDIT_OP_DEADLINE_MS,
  );
  const deadline = Math.min(Date.now() + duration, deps.bounds?.groupDeadlineMs ?? Infinity);
  const onAbort = () => controller.abort(new RedditArchiveError('abort', '归档读取已取消。'));
  deps.signal?.addEventListener('abort', onAbort, { once: true });
  deps.bounds?.signal?.addEventListener('abort', onAbort, { once: true });
  if (deps.signal?.aborted || deps.bounds?.signal?.aborted) onAbort();
  const timer = setTimeout(
    () => controller.abort(new RedditArchiveError('deadline', '归档读取超过本轮期限。')),
    Math.max(0, deadline - Date.now()),
  );
  const bounds = createSearchBoostRunBounds({
    gate: deps.gate ?? gate,
    groupDeadlineMs: duration,
    httpBudget: Math.min(deps.httpBudget ?? REDDIT_OP_HTTP_BUDGET, REDDIT_OP_HTTP_BUDGET),
    signal: controller.signal,
  });
  bounds.groupDeadlineMs = deadline;
  if (deps.bounds) {
    const shared = deps.bounds;
    let localBudget = bounds.httpBudget;
    bounds.semaphore = shared.semaphore;
    bounds.dispatchedEngines = shared.dispatchedEngines;
    bounds.gate = shared.gate;
    // Share the actual mutable counter; a copied number would grant a second budget.
    Object.defineProperty(bounds, 'httpBudget', {
      get: () => Math.min(localBudget, shared.httpBudget),
      set: (n: number) => {
        const spent = Math.min(localBudget, shared.httpBudget) - n;
        localBudget -= spent;
        shared.httpBudget -= spent;
      },
    });
  }
  const ctx = {
    signal: controller.signal,
    deadline,
    bounds,
    check() {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (Date.now() >= deadline)
        throw new RedditArchiveError('deadline', '归档读取超过本轮期限。');
      if (!redditArchiveEnabledIn(configOf(deps)))
        throw new RedditArchiveError(
          'disabled',
          'Reddit 实验归档已关闭；普通 Reddit 网页搜索仍可用。',
        );
      if (deletionLedgerSaturated) throw new RedditArchiveError('safety', DELETION_CAPACITY_NOTE);
    },
    async wait<T>(work: Promise<T>): Promise<T> {
      let abort!: () => void;
      const stop = new Promise<never>((_resolve, reject) => {
        abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', abort, { once: true });
        if (controller.signal.aborted) abort();
      });
      try {
        return await Promise.race([work, stop]);
      } finally {
        controller.signal.removeEventListener('abort', abort);
      }
    },
    close() {
      clearTimeout(timer);
      deps.signal?.removeEventListener('abort', onAbort);
      deps.bounds?.signal?.removeEventListener('abort', onAbort);
    },
  };
  return ctx;
}

function observe<T extends RedditPostEvidence | RedditCommentEvidence>(
  row: T,
  kind: 'post' | 'comment',
): T {
  const key = `${kind}:${row.id}`;
  const prior = deletions.get(key);
  const state = row.deletion;
  const merged: RedditDeletionState = {
    authorDeleted: state.authorDeleted || prior?.authorDeleted === true,
    bodyDeleted: state.bodyDeleted || prior?.bodyDeleted === true,
    bodyRemoved: state.bodyRemoved || prior?.bodyRemoved === true,
    deletedLater: state.deletedLater || prior?.deletedLater === true,
  };
  if (Object.values(merged).some(Boolean) && JSON.stringify(prior) !== JSON.stringify(merged)) {
    searches = new LruTtlCache<RedditSearchOutcome>(600_000, 16);
    reads = new LruTtlCache<RedditReadOutcome>(600_000, 16);
    deletionGeneration++;
    if (deletions.size >= 2048 && !deletions.has(key)) deletionLedgerSaturated = true;
    else {
      deletions.set(key, merged);
      if ('postId' in row) {
        if (affectedThreads.size >= 2048 && !affectedThreads.has(row.postId))
          deletionLedgerSaturated = true;
        else affectedThreads.add(row.postId);
      }
    }
  }
  return {
    ...row,
    deletion: merged,
    author: merged.authorDeleted || merged.deletedLater ? null : row.author,
    text: merged.bodyDeleted || merged.bodyRemoved || merged.deletedLater ? '' : row.text,
    ...('title' in row && merged.deletedLater ? { title: '[已删除帖子]' } : {}),
  };
}
/** Used by mixed search so older index snippets cannot resurrect known deletions. */
export function redditDeletionForUrl(url: string): RedditDeletionState | undefined {
  const id = redditPermalinkIdentity(url);
  return id ? deletions.get(`${id.kind}:${id.commentId ?? id.postId}`) : undefined;
}
/** Whole HTML/index reads can include both a comment and its containing post.
 * Archive comments instead retain their independent entity deletion state. */
export function redditPageReadBlockForUrl(url: string): string | undefined {
  if (deletionLedgerSaturated && isRedditWebUrl(url)) return DELETION_CAPACITY_NOTE;
  const id = redditPermalinkIdentity(url);
  if (
    id &&
    (deletions.has(`${id.kind}:${id.commentId ?? id.postId}`) ||
      deletions.has(`post:${id.postId}`) ||
      affectedThreads.has(id.postId))
  ) {
    return '此页面内容已有删除标记；不从旧网页缓存或索引恢复正文或身份。';
  }
  return undefined;
}
export function maskRedditIndexHit<
  T extends { url: string; title: string; snippet?: string; content?: string },
>(hit: T): T {
  const reason = redditPageReadBlockForUrl(hit.url);
  if (!reason) return hit;
  return {
    ...hit,
    title: deletionLedgerSaturated
      ? 'Reddit 内容暂不可用（删除状态未知）'
      : '[已有删除标记的 Reddit 页面]',
    snippet: reason,
    ...(hit.content !== undefined ? { content: '' } : {}),
  };
}
/** Refresh retained evidence after another asynchronous source has completed. */
export function refreshRedditPostEvidence(post: RedditPostEvidence): RedditPostEvidence {
  return observe(post, 'post');
}
export function refreshRedditSearchOutcome(
  outcome: RedditSearchOutcome,
  config: SearchConfig,
): RedditSearchOutcome {
  const items = outcome.items.map(refreshRedditPostEvidence);
  const disabled = !redditArchiveEnabledIn(config);
  if (disabled || deletionLedgerSaturated)
    return {
      ...outcome,
      items: [],
      via: 'unavailable',
      cacheHit: false,
      stopReason: disabled ? 'disabled' : 'safety',
      warnings: [
        ...outcome.warnings,
        disabled ? 'Reddit 实验归档已关闭；普通 Reddit 网页搜索仍可用。' : DELETION_CAPACITY_NOTE,
      ],
    };
  return { ...outcome, items };
}
/** Synchronous publication gate, including cached, partial and deadline exits. */
export function refreshRedditReadEvidence(
  outcome: RedditReadOutcome,
  config: SearchConfig,
): RedditReadOutcome {
  const post = outcome.post ? observe(outcome.post, 'post') : null;
  const comments = outcome.comments.map((row) => observe(row, 'comment'));
  const disabled = !redditArchiveEnabledIn(config);
  if (disabled || deletionLedgerSaturated)
    return {
      ...outcome,
      post: null,
      comments: [],
      via: 'unavailable',
      cacheHit: false,
      unavailableReason: disabled ? 'disabled' : 'deletion-capacity',
      stopReason:
        outcome.stopReason && outcome.stopReason !== 'success'
          ? outcome.stopReason
          : disabled
            ? 'disabled'
            : 'safety',
      coverage: { ...outcome.coverage, returnedComments: 0, partial: true },
      warnings: [
        ...outcome.warnings,
        disabled ? 'Reddit 实验归档已关闭；未返回归档正文。' : DELETION_CAPACITY_NOTE,
      ],
    };
  return {
    ...outcome,
    post,
    comments,
    coverage: { ...outcome.coverage, returnedComments: comments.length, partial: true },
  };
}
export function resetRedditCachesForTest(): void {
  searches = new LruTtlCache<RedditSearchOutcome>(600_000, 16);
  reads = new LruTtlCache<RedditReadOutcome>(600_000, 16);
  deletions.clear();
  affectedThreads.clear();
  deletionGeneration = 0;
  deletionLedgerSaturated = false;
}

async function contextKey(deps: RedditSearchDeps, ctx: ArchiveContext): Promise<string | null> {
  const token = await ctx.wait(
    (deps.contextToken ?? (() => pageContextTokenForUrl(REDDIT_ARCHIVE_BASE)))(),
  );
  ctx.check();
  return token;
}
function client(deps: RedditSearchDeps, ctx: ReturnType<typeof operation>) {
  let cacheable = true;
  let requests = 0;
  return {
    get cacheable() {
      return cacheable;
    },
    async get(
      op: Parameters<typeof archiveGetJson>[1],
      query: Record<string, string>,
    ): Promise<unknown[]> {
      ctx.check();
      if (requests >= REDDIT_OP_HTTP_BUDGET)
        throw new SearchBoostTransportError('budget', '归档请求预算已耗尽。');
      requests++;
      return archiveGetJson(
        async (url, init, opts) => {
          ctx.check();
          const res = await searchBoostHttp(
            ctx.bounds,
            url,
            init,
            opts,
            async (u, request, options) => {
              ctx.check();
              return (deps.innerFetch ?? netFetch)(u, request, {
                ...options,
                guard: async (hop) => {
                  // The documented endpoints are already canonical HTTPS. Refuse
                  // redirect legs rather than bypass the archive's physical-start queue.
                  if (hop !== u)
                    throw new RedditArchiveError('http', '归档端点发生重定向，已拒绝。');
                  ctx.check();
                  await options?.guard?.(hop);
                  ctx.check();
                },
              });
            },
          );
          if (
            res.setCookie().length ||
            res.header('set-cookie') ||
            /private|no-store/i.test(res.header('cache-control') ?? '') ||
            res.header('vary')
          )
            cacheable = false;
          ctx.check();
          return res;
        },
        op,
        query,
        ctx,
      );
    },
  };
}

function emptySearch(): RedditSearchOutcome {
  return {
    items: [],
    via: 'unavailable',
    retrievalMode: 'archive',
    discovery: 'explicit',
    scopes: [],
    window: { fromUtc: 0, beforeUtc: 0 },
    pagesRequested: 0,
    collected: 0,
    stopReason: 'disabled',
    coverage: 'unknown',
    fetchedAt: new Date().toISOString(),
    cacheHit: false,
    warnings: [],
  };
}

export async function runRedditSearch(
  req: RedditSearchRequest,
  deps: RedditSearchDeps = {},
): Promise<RedditSearchOutcome> {
  const out = emptySearch();
  const ctx = operation(deps);
  const api = client(deps, ctx);
  try {
    ctx.check();
    const query = typeof req.query === 'string' ? req.query.trim() : '';
    if (!query || query.length > 500) throw new Error('搜索词需要 1–500 个字符。');
    const maxPages = boundedInt(req.maxPages, 2, 6);
    const limit = boundedInt(req.limit, 10, 10);
    const { scopes, start, end } = validateRedditSearchWindow(req);
    out.window = { fromUtc: start, beforeUtc: end };
    if (!scopes.length && deps.webSearch) {
      out.discovery = 'web-index';
      const hits = await ctx.wait(deps.webSearch(`${query} site:reddit.com`, ctx.bounds));
      ctx.check();
      for (const hit of hits.slice(0, 30)) {
        const identity = hit.url ? redditPermalinkIdentity(hit.url) : undefined;
        if (identity && !scopes.includes(identity.subreddit) && scopes.length < 5)
          scopes.push(identity.subreddit);
      }
    }
    out.scopes = scopes;
    if (!scopes.length)
      throw new Error('未确定 subreddit 范围，请提供 subreddits；这不是全 Reddit 否定结论。');
    const token = await contextKey(deps, ctx);
    const key = JSON.stringify({
      v: 3,
      anonymous: true,
      enabled: true,
      token,
      query,
      scopes,
      start,
      end,
      maxPages,
      limit,
    });
    const cached = !deps.bounds && token ? searches.get(key) : undefined;
    ctx.check();
    if (cached)
      return {
        ...structuredClone(cached),
        items: cached.items.map((row) => observe(structuredClone(row), 'post')),
        cacheHit: true,
      };
    const generation = deletionGeneration;
    out.via = 'archive';
    out.coverage = 'partial';
    const rows = new Map<string, RedditPostEvidence>();
    const windows = scopes.map((scope) => ({ scope, before: end, done: false }));
    let turn = 0;
    let listing = false;
    let complete = true;
    while (out.pagesRequested < maxPages && windows.some((w) => !w.done)) {
      ctx.check();
      const w = windows[turn++ % windows.length]!;
      if (w.done) continue;
      out.pagesRequested++;
      let data: unknown[];
      try {
        data = await api.get('posts/search', {
          subreddit: w.scope,
          after: String(start),
          before: String(w.before),
          sort: 'desc',
          limit: '100',
          ...(!listing ? { title: query } : {}),
        });
      } catch (err) {
        if (err instanceof RedditArchiveError && err.kind === 'unsupported' && !listing) {
          listing = true;
          out.via = 'archive-listing-fallback';
          out.fallbackReason = '归档端明确拒绝关键词组合；一次回退为范围时间线与本地排序。';
          // Restart affected windows: keyword pages and listing pages cannot share a cursor.
          for (const win of windows) {
            win.before = end;
            win.done = false;
          }
          continue;
        }
        complete = false;
        out.stopReason = failureKind(err);
        out.warnings.push(failureNote(err));
        break;
      }
      if (data.length > 100) throw new RedditArchiveError('shape', '归档返回超过每页 100 条上限。');
      const posts = data
        .map(normalizeArchivePost)
        .filter(
          (row): row is RedditPostEvidence =>
            row !== null &&
            row.subreddit === w.scope &&
            Date.parse(row.publishedAt) / 1000 >= start &&
            Date.parse(row.publishedAt) / 1000 < w.before,
        );
      for (const row of posts)
        rows.set(row.id, observe({ ...row, fetchedAt: out.fetchedAt }, 'post'));
      if (data.length < 100) {
        w.done = true;
        continue;
      }
      const oldest = posts.length
        ? Math.min(...posts.map((r) => Date.parse(r.publishedAt) / 1000))
        : w.before;
      out.boundaryNote =
        '满页游标位于整秒边界；API 无稳定次级游标，同秒记录可能未取全（incomplete boundary coverage）。';
      if (oldest >= w.before) {
        out.stopReason = 'cursor_stalled';
        complete = false;
        break;
      }
      w.before = oldest;
    }
    if (out.stopReason === 'disabled')
      out.stopReason = windows.every((w) => w.done) ? 'archive_window_exhausted' : 'page_budget';
    out.collected = rows.size;
    const terms = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    out.items = [...rows.values()]
      .map((row) => ({
        row,
        score: terms.reduce(
          (n, term) =>
            n +
            (row.title.toLowerCase().includes(term)
              ? 2
              : row.text.toLowerCase().includes(term)
                ? 1
                : 0),
          0,
        ),
      }))
      .filter((r) => r.score > 0 || !listing)
      .sort((a, b) => b.score - a.score || b.row.publishedAt.localeCompare(a.row.publishedAt))
      .slice(0, limit)
      .map((r) => r.row);
    if (!out.items.length) out.warnings.push('归档样本为空不证明没有讨论；覆盖与时效未知。');
    ctx.check();
    if (
      complete &&
      generation === deletionGeneration &&
      api.cacheable &&
      token &&
      !deps.bounds &&
      JSON.stringify(out).length < 524_288 &&
      (await contextKey(deps, ctx)) === token
    )
      searches.set(key, structuredClone(out));
    out.items = out.items.map((row) => observe(row, 'post'));
    return out;
  } catch (err) {
    out.stopReason = failureKind(err);
    out.cancelled = out.stopReason === 'abort';
    out.warnings.push(
      err instanceof Error && failureKind(err) === 'network'
        ? 'Reddit 查询参数无效或范围发现未完成。'
        : failureNote(err),
    );
    // Consent withdrawal never returns formerly enabled archive evidence.
    if (out.stopReason === 'disabled' || out.stopReason === 'safety' || out.cancelled) {
      out.items = [];
      out.via = 'unavailable';
    }
    return out;
  } finally {
    ctx.close();
  }
}

export const REDDIT_TREE_VISIT_LIMIT = 5000;
export const REDDIT_TREE_DEPTH_LIMIT = 64;
interface TreeRows {
  rows: unknown[];
  visited: number;
  truncationReasons: string[];
}
/** Iterators schedule each Listing/array child once without first pushing an
 * unbounded array. Reply depth is distinct from envelope/array wrappers. */
export function walkRedditTree(data: unknown[]): TreeRows {
  const stack: { node: unknown; depth: number; index?: number }[] = [{ node: data, depth: 0 }];
  const rows: unknown[] = [];
  let visited = 0;
  let depthCutoff = false;
  while (stack.length && visited < REDDIT_TREE_VISIT_LIMIT) {
    const { node, depth, index } = stack.pop()!;
    if (Array.isArray(node)) {
      if (index === undefined) visited++;
      const at = index ?? 0;
      if (at < node.length) {
        if (at + 1 < node.length) stack.push({ node, depth, index: at + 1 });
        stack.push({ node: node[at], depth });
      }
      continue;
    }
    visited++;
    if (!node || typeof node !== 'object') continue;
    if (depth > REDDIT_TREE_DEPTH_LIMIT) {
      depthCutoff = true;
      continue;
    }
    const obj = node as Record<string, unknown>;
    if (obj.kind === 't1' || obj.kind === 'more' || typeof obj.id === 'string') rows.push(node);
    const inner =
      obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : obj;
    if (inner.children && typeof inner.children === 'object')
      stack.push({ node: inner.children, depth });
    if (inner.replies && typeof inner.replies === 'object' && inner.replies !== inner.children)
      stack.push({ node: inner.replies, depth: depth + 1 });
  }
  return {
    rows,
    visited,
    truncationReasons: [
      ...(depthCutoff ? ['traversal-depth'] : []),
      ...(stack.length ? ['traversal-visits'] : []),
    ],
  };
}

export async function runRedditRead(
  url: string,
  deps: RedditReadDeps = {},
): Promise<RedditReadOutcome | { error: string }> {
  const identity = redditPermalinkIdentity(url);
  if (!identity) return { error: '不是有效的 Reddit 帖子或评论 permalink。' };
  const canonical = `https://www.reddit.com/r/${identity.subreddit}/comments/${identity.postId}/${identity.commentId ? `comment/${identity.commentId}/` : ''}`;
  const out: RedditReadOutcome = {
    kind: identity.kind,
    url: canonical,
    via: 'unavailable',
    post: null,
    comments: [],
    coverage: {
      returnedComments: 0,
      collapsedComments: 0,
      duplicates: 0,
      cycles: 0,
      malformed: 0,
      missingParents: 0,
      partial: true,
    },
    fetchedAt: new Date().toISOString(),
    cacheHit: false,
    warnings: [],
    expansionRequests: 0,
  };
  const ctx = operation(deps);
  const api = client(deps, ctx);
  const comments: RedditCommentEvidence[] = [];
  const more: RedditMoreNode[] = [];
  const commentIndices = new Map<string, number>();
  const traversalReasons = new Set<string>();
  let malformed = 0;
  let normalizedRows = 0;
  let discardedInput = 0;
  let cycleObservations = 0;
  let limit = REDDIT_DEFAULT_COMMENT_LIMIT;
  const publish = () => refreshRedditReadEvidence(out, configOf(deps));
  const assemble = () => assembleRedditThread(out.post, comments, more);
  const updateCoverage = () => {
    const assembled = assemble();
    cycleObservations = Math.max(cycleObservations, assembled.coverage.cycles);
    out.comments = assembled.comments.slice(0, limit).map((row) => observe(row, 'comment'));
    const ids = new Set(out.comments.map((c) => c.id));
    for (const c of out.comments)
      c.parentPresent = c.parentKind === 'post' || ids.has(c.parentId ?? '');
    const collapsedComments = new Set(more.flatMap((m) => m.children).filter((id) => !ids.has(id)))
      .size;
    const unavailableCollapsed = more.some(
      (m) => m.count !== undefined && m.count > m.children.length,
    );
    const reasons = [
      ...new Set([
        ...(assembled.coverage.truncationReasons ?? []),
        ...traversalReasons,
        ...(discardedInput ? ['normalization-input-limit'] : []),
        ...(assembled.comments.length > limit ? ['comment-limit'] : []),
        ...(collapsedComments ? ['unexpanded-comments'] : []),
        ...(unavailableCollapsed ? ['collapsed-count-unknown'] : []),
      ]),
    ];
    out.coverage = {
      ...assembled.coverage,
      returnedComments: out.comments.length,
      malformed,
      cycleObservations,
      truncated: reasons.length > 0,
      truncationReasons: reasons,
      partialReasons: [
        ...(assembled.coverage.partialReasons ?? []),
        ...(cycleObservations ? ['invalid-cycles-observed'] : []),
        ...(malformed ? ['malformed-rows'] : []),
        ...(out.stopReason && out.stopReason !== 'success' ? [out.stopReason] : []),
      ],
      discardedComments:
        (assembled.coverage.discardedComments ?? 0) +
        Math.max(0, assembled.comments.length - limit),
      discardedRows: discardedInput,
      missingParents: out.comments.filter((c) => !c.parentPresent).length,
      collapsedComments,
    };
    if (unavailableCollapsed && !out.warnings.some((w) => w.includes('实际缺失数量未知')))
      out.warnings.push('折叠节点报告的计数超过可见 ID；实际缺失数量未知。');
    return assembled;
  };
  try {
    ctx.check();
    limit = boundedInt(deps.commentLimit, 50, 200);
    const token = await contextKey(deps, ctx);
    const key = JSON.stringify({ v: 4, anonymous: true, enabled: true, token, ...identity, limit });
    const cached = !deps.bounds && token ? reads.get(key) : undefined;
    ctx.check();
    if (cached)
      return refreshRedditReadEvidence(
        { ...structuredClone(cached), cacheHit: true },
        configOf(deps),
      );
    const generation = deletionGeneration;
    const postRows = await api.get('posts/ids', { ids: identity.postId });
    const post = postRows
      .map(normalizeArchivePost)
      .find((row) => row?.id === identity.postId && row.subreddit === identity.subreddit);
    if (!post) return { error: '归档未找到匹配帖子（可能缺失或不可用，不能证明原帖不存在）。' };
    out.via = 'archive';
    out.post = observe({ ...post, fetchedAt: out.fetchedAt }, 'post');
    const collect = (rows: unknown[], expectedIds?: Set<string>) => {
      const capacity = Math.max(0, REDDIT_MAX_ASSEMBLY_COMMENTS - normalizedRows);
      const acceptedIds = expectedIds ? new Set(assemble().comments.map((c) => c.id)) : null;
      discardedInput += Math.max(0, rows.length - capacity);
      for (const row of rows.slice(0, capacity)) {
        normalizedRows++;
        const comment = normalizeArchiveComment(row, identity.postId);
        if (
          comment &&
          comment.subreddit === post.subreddit &&
          (!expectedIds || expectedIds.has(comment.id))
        ) {
          const row = observe({ ...comment, fetchedAt: out.fetchedAt }, 'comment');
          const prior = commentIndices.get(comment.id);
          // An exact ID read may correct a rejected cyclic tree row. Rejected
          // IDs neither consume output capacity nor block one bounded lookup.
          if (prior !== undefined && acceptedIds && !acceptedIds.has(comment.id))
            comments[prior] = row;
          else {
            if (prior === undefined) commentIndices.set(comment.id, comments.length);
            comments.push(row);
          }
        } else {
          const collapsed = normalizeMoreNode(row, identity.postId);
          if (collapsed) more.push(collapsed);
          else malformed++;
        }
      }
      updateCoverage();
    };
    let complete = true;
    try {
      if (identity.commentId) {
        collect(
          await api.get('comments/ids', { ids: identity.commentId }),
          new Set([identity.commentId]),
        );
        if (!comments.some((c) => c.id === identity.commentId))
          out.warnings.push('目标评论缺失；下方仅为帖子上下文，不能当作该评论正文。');
      }
      const walked = walkRedditTree(
        await api.get('comments/tree', {
          link_id: `t3_${identity.postId}`,
          limit: String(limit),
          start_breadth: '4',
          start_depth: '4',
        }),
      );
      walked.truncationReasons.forEach((reason) => traversalReasons.add(reason));
      collect(walked.rows);
      const acceptedTree = assemble().comments;
      const expanded = new Set(acceptedTree.map((c) => c.id));
      let accepted = acceptedTree.length;
      for (
        let i = 0;
        i < more.length &&
        out.expansionRequests < REDDIT_MAX_EXPANSION_REQUESTS &&
        accepted < limit;
        i++
      ) {
        const pending = more[i]!.children.filter((id) => !expanded.has(id));
        while (
          pending.length &&
          out.expansionRequests < REDDIT_MAX_EXPANSION_REQUESTS &&
          accepted < limit
        ) {
          ctx.check();
          const batch = pending.splice(0, Math.min(100, limit - accepted));
          batch.forEach((id) => expanded.add(id));
          out.expansionRequests++;
          collect(await api.get('comments/ids', { ids: batch.join(',') }), new Set(batch));
          accepted = assemble().comments.length;
        }
      }
    } catch (err) {
      complete = false;
      out.stopReason = failureKind(err);
      out.warnings.push(failureNote(err));
      if (['disabled', 'abort', 'deadline', 'safety'].includes(out.stopReason)) throw err;
    }
    ctx.check();
    out.stopReason ??= 'success';
    updateCoverage();
    const final = publish();
    if (
      complete &&
      final.via === 'archive' &&
      generation === deletionGeneration &&
      api.cacheable &&
      token &&
      !deps.bounds &&
      JSON.stringify(final).length < 524_288 &&
      (await contextKey(deps, ctx)) === token
    )
      reads.set(key, structuredClone(final));
    return refreshRedditReadEvidence(final, configOf(deps));
  } catch (err) {
    out.stopReason = failureKind(err);
    out.cancelled = out.stopReason === 'abort';
    out.timedOut = out.stopReason === 'deadline';
    out.warnings.push(failureNote(err));
    updateCoverage();
    if (out.cancelled) {
      out.post = null;
      out.comments = [];
      out.via = 'unavailable';
      out.coverage.returnedComments = 0;
    }
    return publish();
  } finally {
    ctx.close();
  }
}

export function renderRedditReadMarkdown(
  out: RedditReadOutcome,
  maxChars = Infinity,
): { content: string; truncated: boolean } {
  const p = out.post;
  const lines = [
    `> 路线：${out.via === 'unavailable' ? '归档不可用' : 'Arctic Shift 归档（非实时）'}；取得时间：${out.fetchedAt}`,
    `> 来源：${out.url}`,
    `> 覆盖：${out.coverage.returnedComments} 条评论；折叠 ID ${out.coverage.collapsedComments}；缺失父节点 ${out.coverage.missingParents}；partial（样本不等于完整讨论）`,
    ...(out.coverage.truncated
      ? [
          `> 样本已截断或仍有内容未读取（truncated）：${out.coverage.truncationReasons?.join('、') ?? '读取上限'}。`,
        ]
      : []),
    ...(out.stopReason && out.stopReason !== 'success'
      ? [`> 读取状态：${out.stopReason}；以上仅为已取得的部分证据。`]
      : []),
    ...out.warnings.map((w) => `> 注：${w}`),
    '',
  ];
  if (p) {
    const d = p.deletion;
    if (Object.values(d).some(Boolean))
      lines.push(
        `> 删除标记：${d.deletedLater ? '后被删除；' : ''}${d.authorDeleted ? '作者已删除；' : ''}${d.bodyDeleted ? '正文已删除；' : ''}${d.bodyRemoved ? '正文被移除；' : ''}`,
      );
    lines.push(
      `# ${p.title}`,
      `r/${p.subreddit} · u/${p.author ?? '[未知或已删除]'} · ${p.url}`,
      `发表：${p.publishedAt}；归档取得：${p.archiveRetrievedAt ?? '未知'}；归档更新：${p.archiveUpdatedAt ?? '未知'}`,
      `归档观测（非实时）：得分 ${p.score ?? '未知'}；评论数 ${p.numComments ?? '未知'}。`,
      '',
      p.text,
      '',
      '## 评论（归档样本）',
      '',
    );
  }
  for (const comment of out.comments)
    lines.push(
      renderCommentMarkdown(comment, comment.depth ?? 0),
      `  发表：${comment.publishedAt}；归档取得：${comment.archiveRetrievedAt ?? '未知'}；归档更新：${comment.archiveUpdatedAt ?? '未知'}`,
      '',
    );
  if (!out.comments.length) lines.push('未取得评论样本；空样本不证明没有讨论。');
  const full = lines.join('\n');
  return { content: full.slice(0, maxChars), truncated: full.length > maxChars };
}
