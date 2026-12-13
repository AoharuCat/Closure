/**
 * SearchBoost Reddit model layer (10-11-search-boost-reddit child).
 *
 * Pure validation/normalization for Reddit archive evidence — NO network.
 * Provenance: the post-projection contract adapts the MIT-licensed
 * SearchBoost 0.3.0-beta2 collector (`vendor/search-boost/upstream/reddit.mjs`
 * @ db74660, `post()` lines 10–23) with Closure extensions it lacked:
 * comment normalization, `more` nodes, deletion markers, the four-time
 * contract and thread assembly. The unlicensed reddit-research / arctic_shift
 * repositories contributed methodology only — no code copied.
 *
 * Trust rules (design RD01/RD02):
 *   - IDs are validated (base36, bounded length); t3_/t1_ prefixes accepted;
 *   - ONLY exact Reddit hosts parse as permalinks (lookalike domains never
 *     lend identity — mirror of the X xIdentity discipline);
 *   - provider HTML/Markdown in bodies is untrusted text, never instructions;
 *   - published / archiveRetrievedAt / archiveUpdatedAt(when known) /
 *     fetchedAt are distinct — counters are archived observations, unknown
 *     stays unknown (never 0);
 *   - deletion states render markers BEFORE the body; author deletion and
 *     body deletion are distinct; nothing resurrects deleted content.
 */

// ── IDs ──

/** Valid base36 Reddit ID body (posts/comments share the alphabet). */
export function validRedditId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9]{3,12}$/i.test(value);
}

/** Strip an optional t3_/t1_ prefix and return the validated bare id. */
export function normalizeRedditId(value: unknown, kind: 'post' | 'comment'): string | undefined {
  if (typeof value !== 'string') return undefined;
  const bare = value.replace(/^t[13]_/i, '');
  if (!validRedditId(bare)) return undefined;
  if (kind === 'post' && /^t1_/i.test(value)) return undefined;
  if (kind === 'comment' && /^t3_/i.test(value)) return undefined;
  return bare.toLowerCase();
}

// ── Permalinks (exact hosts only) ──

const REDDIT_HOSTS = new Set(['www.reddit.com', 'reddit.com', 'np.reddit.com', 'old.reddit.com']);

/** Privacy gates also cover ordinary Reddit pages that are not permalinks. */
export function isRedditWebUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      ['https:', 'http:'].includes(parsed.protocol) &&
      REDDIT_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export interface RedditPermalinkIdentity {
  kind: 'post' | 'comment';
  postId: string;
  commentId?: string;
  subreddit: string;
}

/**
 * Parse an exact-host Reddit post/comment permalink. Accepted path shapes:
 *   /r/{sub}/comments/{postId}                      → post
 *   /r/{sub}/comments/{postId}/{slug}               → post
 *   /r/{sub}/comments/{postId}/{slug}/{commentId}   → comment (classic)
 *   /r/{sub}/comments/{postId}/comment/{commentId}  → comment (modern)
 * A URL on any other host (or path shape) yields undefined — domain spoofing
 * never enters the Reddit reader.
 */
export function redditPermalinkIdentity(url: string): RedditPermalinkIdentity | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  if (
    !REDDIT_HOSTS.has(parsed.hostname.toLowerCase()) ||
    parsed.username ||
    parsed.password ||
    parsed.port
  )
    return undefined;
  const segments = parsed.pathname.split('/').filter(Boolean);
  // /r/{sub}/comments/{postId}[...]
  if (
    segments.length < 4 ||
    segments.length > 6 ||
    segments[0]!.toLowerCase() !== 'r' ||
    segments[2]!.toLowerCase() !== 'comments'
  ) {
    return undefined;
  }
  const subreddit = segments[1]!.toLowerCase();
  if (!validSubreddit(subreddit)) return undefined;
  const postId = segments[3]!.toLowerCase();
  if (!validRedditId(postId)) return undefined;
  const rest = segments.slice(4);
  let commentId: string | undefined;
  // One trailing segment is a title slug; two are slug/commentId.
  if (rest.length === 2) commentId = rest[1]!.toLowerCase();
  if (commentId !== undefined && !validRedditId(commentId)) return undefined;
  if (rest.length === 1 && rest[0] === 'comment') return undefined;
  return {
    kind: commentId ? 'comment' : 'post',
    postId,
    ...(commentId ? { commentId } : {}),
    subreddit,
  };
}

/** Valid subreddit name (upstream beta2 validSubreddit). */
export function validSubreddit(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_]{2,21}$/.test(value);
}

// ── Archive rows → normalized evidence ──

export type RedditDeletionState = {
  authorDeleted: boolean;
  bodyDeleted: boolean;
  bodyRemoved: boolean;
  deletedLater: boolean;
};

export interface RedditPostEvidence {
  id: string;
  subreddit: string;
  url: string;
  title: string;
  /** Untreated body text ('' when absent); deletion markers ride `deletion`. */
  text: string;
  author: string | null;
  /** Post publication time (created_utc). */
  publishedAt: string;
  /** When the archive last retrieved/observed this row. */
  archiveRetrievedAt: string | null;
  /** When the archive later re-retrieved/updated it (when known). */
  archiveUpdatedAt: string | null;
  /** Local read time — set by the runner, not the row. */
  fetchedAt?: string;
  score?: number;
  numComments?: number;
  upvoteRatio?: number;
  deletion: RedditDeletionState;
}

const UTC_SECONDS_MAX = 32_503_680_000;

function utcSecondsToIso(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value)))
    return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > UTC_SECONDS_MAX) return null;
  return new Date(n * 1000).toISOString();
}

function numOrUndefined(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)))
    return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function deletionState(row: Record<string, unknown>): RedditDeletionState {
  const body =
    typeof row.body === 'string' ? row.body : typeof row.selftext === 'string' ? row.selftext : '';
  const author = typeof row.author === 'string' ? row.author : '';
  const meta = (row._meta && typeof row._meta === 'object' ? row._meta : {}) as Record<
    string,
    unknown
  >;
  return {
    authorDeleted: author === '[deleted]',
    bodyDeleted: body === '[deleted]',
    bodyRemoved:
      body === '[removed]' ||
      (typeof row.removed_by_category === 'string' && row.removed_by_category.length > 0),
    deletedLater: meta.was_deleted_later === true,
  };
}

/**
 * Normalize one archive post row (adapts beta2 `post()`: ID/subreddit/created
 * validation with the strictness kept; adds counters, archive times and the
 * deletion contract the upstream projection dropped).
 */
export function normalizeArchivePost(row: unknown): RedditPostEvidence | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.replace(/^t3_/i, '').toLowerCase() : '';
  if (!validRedditId(id)) return null;
  const subreddit = typeof r.subreddit === 'string' ? r.subreddit.toLowerCase() : '';
  if (!validSubreddit(subreddit)) return null;
  const publishedAt = utcSecondsToIso(r.created_utc);
  if (!publishedAt) return null;
  if (typeof r.title !== 'string') return null;
  const title = r.title.slice(0, 500);
  const state = deletionState(r);
  const text =
    state.deletedLater || state.bodyDeleted || state.bodyRemoved
      ? ''
      : typeof r.selftext === 'string'
        ? r.selftext
        : '';
  const author =
    typeof r.author === 'string' && r.author && r.author !== '[deleted]'
      ? r.author.slice(0, 200)
      : null;
  return {
    id,
    subreddit,
    url: `https://www.reddit.com/r/${subreddit}/comments/${id}/`,
    title: state.deletedLater ? '[已删除帖子]' : title,
    text,
    author: state.deletedLater ? null : author,
    publishedAt,
    archiveRetrievedAt: utcSecondsToIso(r.retrieved_on),
    archiveUpdatedAt:
      utcSecondsToIso((r._meta as Record<string, unknown> | undefined)?.retrieved_2nd_on) ??
      utcSecondsToIso(r.updated_on),
    ...(numOrUndefined(r.score) !== undefined ? { score: numOrUndefined(r.score) } : {}),
    ...(numOrUndefined(r.num_comments) !== undefined &&
    Number.isInteger(numOrUndefined(r.num_comments)) &&
    numOrUndefined(r.num_comments)! >= 0
      ? { numComments: numOrUndefined(r.num_comments) }
      : {}),
    ...(numOrUndefined(r.upvote_ratio) !== undefined &&
    numOrUndefined(r.upvote_ratio)! >= 0 &&
    numOrUndefined(r.upvote_ratio)! <= 1
      ? { upvoteRatio: numOrUndefined(r.upvote_ratio) }
      : {}),
    deletion: state,
  };
}

export interface RedditCommentEvidence {
  id: string;
  postId: string;
  parentId: string | null;
  parentKind: 'post' | 'comment';
  subreddit: string;
  /** Real independent permalink (provider's when present, validated fallback otherwise). */
  url: string;
  text: string;
  author: string | null;
  publishedAt: string;
  archiveRetrievedAt: string | null;
  archiveUpdatedAt: string | null;
  fetchedAt?: string;
  score?: number;
  depth?: number;
  deletion: RedditDeletionState;
  /** Parent appears in this result set (false → missing-parent placeholder). */
  parentPresent?: boolean;
}

/**
 * Normalize one archive comment row (kind t1 / flat data). Cross-thread rows
 * (link_id ≠ the expected post) are rejected by the caller, not silently
 * merged; the row's own link_id is authoritative for its permalink.
 */
export function normalizeArchiveComment(
  row: unknown,
  expectedPostId: string,
): RedditCommentEvidence | null {
  if (!row || typeof row !== 'object') return null;
  const kind = (row as Record<string, unknown>).kind;
  let data = row as Record<string, unknown>;
  if (kind === 't1') {
    const inner = (row as Record<string, unknown>).data;
    if (!inner || typeof inner !== 'object') return null;
    data = inner as Record<string, unknown>;
  } else if (kind !== undefined && kind !== 't1') {
    return null; // more/LabeledRichter etc. are handled separately
  }
  const id = typeof data.id === 'string' ? data.id.replace(/^t1_/i, '').toLowerCase() : '';
  if (!validRedditId(id)) return null;
  const postId = normalizeRedditId(data.link_id, 'post');
  if (!postId || postId !== expectedPostId) return null; // cross-thread row — reject
  const subreddit = typeof data.subreddit === 'string' ? data.subreddit.toLowerCase() : '';
  if (!validSubreddit(subreddit)) return null;
  const publishedAt = utcSecondsToIso(data.created_utc);
  if (!publishedAt) return null;
  if (typeof data.parent_id !== 'string' || !/^t[13]_/i.test(data.parent_id)) return null;
  const parentId =
    normalizeRedditId(data.parent_id, 'comment') ?? normalizeRedditId(data.parent_id, 'post');
  if (!parentId || (/^t3_/i.test(data.parent_id) && parentId !== postId)) return null;
  const providerPermalink = typeof data.permalink === 'string' ? data.permalink : '';
  let url: string;
  try {
    const parsed = new URL(providerPermalink, 'https://www.reddit.com');
    const identity = redditPermalinkIdentity(parsed.toString());
    url =
      identity &&
      identity.kind === 'comment' &&
      identity.postId === postId &&
      identity.commentId === id &&
      identity.subreddit === subreddit
        ? parsed.toString()
        : `https://www.reddit.com/r/${subreddit}/comments/${postId}/comment/${id}/`;
  } catch {
    url = `https://www.reddit.com/r/${subreddit}/comments/${postId}/comment/${id}/`;
  }
  const state = deletionState(data);
  const text =
    state.deletedLater || state.bodyDeleted || state.bodyRemoved
      ? ''
      : typeof data.body === 'string'
        ? data.body
        : '';
  const author =
    typeof data.author === 'string' && data.author && data.author !== '[deleted]'
      ? data.author.slice(0, 200)
      : null;
  return {
    id,
    postId,
    parentId,
    parentKind: /^t3_/i.test(data.parent_id) ? 'post' : 'comment',
    subreddit,
    url,
    text,
    author: state.deletedLater ? null : author,
    publishedAt,
    archiveRetrievedAt: utcSecondsToIso(data.retrieved_on),
    archiveUpdatedAt:
      utcSecondsToIso((data._meta as Record<string, unknown> | undefined)?.retrieved_2nd_on) ??
      utcSecondsToIso(data.updated_on),
    ...(numOrUndefined(data.score) !== undefined ? { score: numOrUndefined(data.score) } : {}),
    ...(typeof data.depth === 'number' && Number.isFinite(data.depth) && data.depth >= 0
      ? { depth: Math.trunc(data.depth) }
      : {}),
    deletion: state,
  };
}

/** A `more` node from the comments tree: collapsed comment IDs + advertised count. */
export interface RedditMoreNode {
  kind: 'more';
  postId: string;
  parentId: string | null;
  /** Collapsed child comment IDs (validated, deduped, capped). */
  children: string[];
  /** Provider-advertised collapsed count (unknown stays undefined). */
  count?: number;
}

export function normalizeMoreNode(row: unknown, expectedPostId: string): RedditMoreNode | null {
  if (!row || typeof row !== 'object') return null;
  const kind = (row as Record<string, unknown>).kind;
  let data = row as Record<string, unknown>;
  if (kind === 'more') {
    const inner = (row as Record<string, unknown>).data;
    if (!inner || typeof inner !== 'object') return null;
    data = inner as Record<string, unknown>;
  } else if (kind !== undefined) {
    return null;
  } else if (!Array.isArray(data.children)) {
    return null;
  }
  if (data.link_id !== undefined && normalizeRedditId(data.link_id, 'post') !== expectedPostId)
    return null;
  const parentId =
    normalizeRedditId(data.parent_id, 'comment') ?? normalizeRedditId(data.parent_id, 'post');
  if (
    data.parent_id !== undefined &&
    (typeof data.parent_id !== 'string' || !/^t[13]_/i.test(data.parent_id) || !parentId)
  )
    return null;
  if (
    typeof data.parent_id === 'string' &&
    /^t3_/i.test(data.parent_id) &&
    parentId !== expectedPostId
  )
    return null;
  const children = Array.isArray(data.children)
    ? [
        ...new Set(
          data.children.filter((c): c is string => validRedditId(c)).map((c) => c.toLowerCase()),
        ),
      ].slice(0, 500)
    : [];
  return {
    kind: 'more',
    postId: expectedPostId,
    ...(parentId && parentId !== expectedPostId ? { parentId } : { parentId: expectedPostId }),
    children,
    ...(numOrUndefined(data.count) !== undefined &&
    Number.isInteger(numOrUndefined(data.count)) &&
    numOrUndefined(data.count)! >= 0
      ? { count: numOrUndefined(data.count) }
      : {}),
  };
}

// ── Thread assembly (cycles / duplicates / missing parents / partial) ──

export interface RedditThreadCoverage {
  truncated?: boolean;
  truncationReasons?: string[];
  partialReasons?: string[];
  discardedComments?: number;
  discardedRows?: number;
  cycleObservations?: number;
  returnedComments: number;
  collapsedComments: number;
  /** Comments dropped: duplicate ID (kept first), cycle, or malformed row. */
  duplicates: number;
  cycles: number;
  malformed: number;
  /** Comments whose parent is NOT in the returned set (missing-parent markers). */
  missingParents: number;
  partial: boolean;
  note?: string;
}

export interface RedditThread {
  post: RedditPostEvidence | null;
  comments: RedditCommentEvidence[];
  more: RedditMoreNode[];
  coverage: RedditThreadCoverage;
}

/** Larger than the finite tree+four ID batches; bounds pure callers too. */
export const REDDIT_MAX_ASSEMBLY_COMMENTS = 6000;

/**
 * Assemble a thread from normalized rows: dedupe by comment ID, reject cycles
 * (a parent chain that revisits a node), keep missing-parent rows with their
 * `parentPresent:false` marker, and count everything honestly. A single page
 * or sample is NEVER marked complete (partial=true unless the archive itself
 * returned zero `more` nodes AND all comments — still reported as partial
 * observation because archive coverage is not live coverage).
 */
export function assembleRedditThread(
  post: RedditPostEvidence | null,
  comments: readonly RedditCommentEvidence[],
  moreNodes: readonly RedditMoreNode[],
): RedditThread {
  const byId = new Map<string, RedditCommentEvidence>();
  let duplicates = 0;
  const discardedComments = Math.max(0, comments.length - REDDIT_MAX_ASSEMBLY_COMMENTS);
  for (const comment of comments.slice(0, REDDIT_MAX_ASSEMBLY_COMMENTS)) {
    if (byId.has(comment.id)) duplicates++;
    else byId.set(comment.id, { ...comment });
  }
  const cycleIds = new Set<string>();
  const done = new Set<string>();
  const depths = new Map<string, number>();
  // Each edge is visited once; unwind memoizes depth. No per-row ancestor
  // rescans or path.indexOf in the Electron main thread.
  for (const comment of byId.values()) {
    if (done.has(comment.id)) continue;
    const path: string[] = [];
    const position = new Map<string, number>();
    let cursor: RedditCommentEvidence | undefined = comment;
    while (cursor && !done.has(cursor.id)) {
      const at = position.get(cursor.id);
      if (at !== undefined) {
        for (const id of path.slice(at)) cycleIds.add(id);
        break;
      }
      position.set(cursor.id, path.length);
      path.push(cursor.id);
      if (cursor.parentKind === 'post') break;
      cursor = byId.get(cursor.parentId ?? '');
    }
    for (let i = path.length - 1; i >= 0; i--) {
      const row = byId.get(path[i]!)!;
      const parentDepth =
        row.parentKind === 'comment' && !cycleIds.has(row.parentId ?? '')
          ? depths.get(row.parentId ?? '')
          : undefined;
      depths.set(row.id, !cycleIds.has(row.id) && parentDepth !== undefined ? parentDepth + 1 : 0);
      done.add(row.id);
    }
  }
  const kept = [...byId.values()].filter((c) => !cycleIds.has(c.id));
  const idSet = new Set(kept.map((c) => c.id));
  let missingParents = 0;
  for (const comment of kept) {
    comment.parentPresent = comment.parentKind === 'post' || idSet.has(comment.parentId ?? '');
    if (!comment.parentPresent) missingParents++;
    comment.depth = depths.get(comment.id) ?? 0;
  }
  const cycles = cycleIds.size;
  const malformed = 0;
  const collapsedComments = moreNodes.reduce((n, m) => n + (m.count ?? m.children.length), 0);
  return {
    post,
    comments: kept,
    more: [...moreNodes],
    coverage: {
      returnedComments: kept.length,
      collapsedComments,
      duplicates,
      cycles,
      malformed,
      discardedComments,
      truncated: discardedComments > 0,
      truncationReasons: discardedComments ? ['assembly-input-limit'] : [],
      partialReasons: [
        'archive-coverage-unknown',
        ...(cycles ? ['invalid-cycles'] : []),
        ...(missingParents ? ['missing-parents'] : []),
      ],
      missingParents,
      partial: true,
      note: '归档观测样本——不构成完整讨论（覆盖/延迟/删除状态均为归档视角，非实时）。',
    },
  };
}

/** Render one comment with deletion markers BEFORE the body (never after, never resurrected). */
export function renderCommentMarkdown(comment: RedditCommentEvidence, depth: number): string {
  const indent = '  '.repeat(Math.min(depth, 8));
  const markers: string[] = [];
  if (comment.deletion.deletedLater) markers.push('后被删除（归档标记 _meta.was_deleted_later）');
  if (comment.deletion.authorDeleted) markers.push('作者已删除');
  if (comment.deletion.bodyRemoved) markers.push('正文被移除 [removed]');
  else if (comment.deletion.bodyDeleted) markers.push('正文已删除 [deleted]');
  const head = `${indent}- u/${comment.author ?? '[未知或已删除作者]'}（${comment.url}${comment.parentPresent === false ? '；缺失父节点' : ''}${comment.score !== undefined ? `；归档得分 ${comment.score}（非实时）` : ''}）`;
  const markerLine = markers.length ? `${indent}  > [删除标记：${markers.join('；')}]` : '';
  const body = comment.text.trim() || '(正文为空)';
  return [head, markerLine, `${indent}  ${body}`].filter(Boolean).join('\n');
}
