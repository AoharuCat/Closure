/** Arctic protocol adapter. Collection/ranking adapted from SearchBoost beta2
 * reddit.mjs (MIT, db746603); see vendor/search-boost/README.md. No home/FS cache.
 * Only the published protocol of the unlicensed Arctic/reddit-research repos is used. */
import type { SearchBoostHttpFn } from './searchBoostEngines';

export const REDDIT_ARCHIVE_BASE = 'https://arctic-shift.photon-reddit.com';
export const REDDIT_OP_DEADLINE_MS = 30_000;
export const REDDIT_OP_HTTP_BUDGET = 10;
export const REDDIT_PAGE_LIMIT = 100;
export const REDDIT_DEFAULT_PAGES = 2;
export const REDDIT_MAX_PAGES = 6;
export const REDDIT_MAX_SCOPES = 5;
export const REDDIT_DEFAULT_WINDOW_DAYS = 30;
export type ArchiveOp =
  | 'posts/search'
  | 'posts/ids'
  | 'comments/search'
  | 'comments/ids'
  | 'comments/tree';

/** One process-wide queue, including all searchers and readers. */
let nextStart = 0;
let tail: Promise<void> = Promise.resolve();
export function resetRedditQueueForTest(): void {
  nextStart = 0;
  tail = Promise.resolve();
}

export class RedditArchiveError extends Error {
  constructor(
    readonly kind:
      | 'disabled'
      | 'abort'
      | 'deadline'
      | 'rate'
      | 'http'
      | 'shape'
      | 'unsupported'
      | 'safety',
    message: string,
  ) {
    super(message);
    this.name = 'RedditArchiveError';
  }
}

export interface ArchiveContext {
  signal: AbortSignal;
  deadline: number;
  check(): void;
  wait<T>(work: Promise<T>): Promise<T>;
}

async function queued<T>(ctx: ArchiveContext, dispatch: () => Promise<T>): Promise<T> {
  const prior = tail;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  tail = prior.then(() => gate);
  try {
    await ctx.wait(prior);
    ctx.check();
    const delay = Math.max(0, nextStart - Date.now());
    if (Date.now() + delay >= ctx.deadline)
      throw new RedditArchiveError('rate', '归档限速等待超过本轮期限，已停止。');
    if (delay) {
      let timer!: ReturnType<typeof setTimeout>;
      try {
        await ctx.wait(
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, delay);
          }),
        );
      } finally {
        clearTimeout(timer);
      }
    }
    ctx.check();
    // Admission precedes asynchronous DNS/host/semaphore waits. Releasing
    // here would let delayed guards bunch multiple real Session.fetch calls.
    // Hold the queue through the bounded response and then leave one second;
    // this conservatively spaces physical starts without a second fetch seam.
    try {
      return await ctx.wait(dispatch());
    } finally {
      nextStart = Math.max(nextStart, Date.now() + 1000);
    }
  } finally {
    release();
  }
}

export function rateResetDeadlineMs(
  headers: { get(name: string): string | null },
  now: number,
): number | null {
  const epoch = headers.get('x-ratelimit-reset-at')?.trim();
  const remaining = headers.get('x-ratelimit-reset')?.trim();
  const retry = headers.get('retry-after')?.trim();
  const candidates: number[] = [];
  if (epoch && /^\d+(\.\d+)?$/.test(epoch)) {
    const n = Number(epoch);
    candidates.push(n < 1e12 ? n * 1000 : n);
  }
  if (remaining && /^\d+(\.\d+)?$/.test(remaining)) candidates.push(now + Number(remaining) * 1000);
  if (retry)
    candidates.push(/^\d+(\.\d+)?$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry));
  // A finite Number need not be a representable Date. Validate before the
  // process-global queue is mutated or toISOString is used in a refusal.
  const valid = candidates.filter(
    (n) => Number.isFinite(n) && n > now && n <= 8.64e15 && Number.isFinite(new Date(n).getTime()),
  );
  return valid.length ? Math.max(...valid) : null;
}

export async function archiveGetJson(
  http: SearchBoostHttpFn,
  op: ArchiveOp,
  query: Record<string, string>,
  ctx: ArchiveContext,
): Promise<unknown[]> {
  return queued(ctx, async () => {
    const url = new URL(`/api/${op}`, REDDIT_ARCHIVE_BASE);
    url.search = new URLSearchParams(query).toString();
    const res = await http(
      url.toString(),
      { credentials: 'omit', headers: { accept: 'application/json' } },
      {
        strictRedirect: true,
        allowedOrigins: [REDDIT_ARCHIVE_BASE],
        engineId: 'reddit-archive',
      },
    );
    ctx.check();
    const reset = rateResetDeadlineMs({ get: (name) => res.header(name) }, Date.now());
    if (res.status === 429 || res.status === 403) {
      nextStart = Math.max(nextStart, reset ?? Date.now() + 1000);
      throw new RedditArchiveError(
        'rate',
        `归档服务拒绝请求（HTTP ${res.status}），已停止；${reset ? `限速至 ${new Date(reset).toISOString()}` : '重置时间未知'}。`,
      );
    }
    if (reset && res.header('x-ratelimit-remaining') === '0')
      nextStart = Math.max(nextStart, reset);
    const body = await res.text();
    if (!res.ok) {
      // Only an explicit unsupported keyword shape permits ONE listing fallback.
      if (
        op === 'posts/search' &&
        query.title &&
        res.status === 422 &&
        /unsupported|not supported|invalid combination|requires subreddit/i.test(
          body.slice(0, 1024),
        )
      ) {
        throw new RedditArchiveError('unsupported', '归档端不支持该关键词查询组合。');
      }
      throw new RedditArchiveError('http', `归档请求失败（HTTP ${res.status}）。`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new RedditArchiveError('shape', '归档响应不是有效 JSON。');
    }
    const data =
      parsed && typeof parsed === 'object' ? (parsed as { data?: unknown; error?: unknown }) : null;
    if (!data || data.error || !Array.isArray(data.data))
      throw new RedditArchiveError('shape', '归档响应结构异常或包含服务错误。');
    return data.data;
  });
}
