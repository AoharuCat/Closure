/**
 * SearchBoost X result pipeline (10-11 search-boost-x child).
 *
 * Faithful TS port of vendored `upstream/x/x-pipeline.js` (stable 0.2.4 @
 * a218d8a) plus the two `results.js` helpers it imports that were not yet
 * ported (`isoDate`, `filterVerified`). Shared X result contract: providers
 * only retrieve/decode; EVERY runtime path finishes here —
 * normalize → merge/dedupe → filter (verified metadata only) → limit.
 *
 * Metadata trust (root requirement): URL-derived identity outranks
 * model-provided ids/handles; Snowflake dates are decoded when the id shape
 * carries them; unknown engagement metrics STAY undefined (never 0);
 * tri-state filter checks drop rows whose metadata cannot VERIFY an explicit
 * constraint (never pass them through and never silently invert).
 *
 * Host boundary differences vs upstream (auditable, per vendor README):
 *   - no imports of upstream modules; helpers come from searchBoostFusion
 *     (already-ported results.js semantics);
 *   - explicit metadata trust and exclusive UTC end dates repair upstream
 *     assumptions; citations remain separate from deduplication identities.
 */
import { getLogger } from '@closure/shell-core/logger';
import { dedupeBy, normalizeHandle, resultLimit, xIdentity } from './searchBoostFusion';

// ── results.js helpers not previously ported ──

const validDay = (day: string): boolean =>
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;

/** upstream results.js isoDate — ISO normalization with day sanity check. */
export function isoDate(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const text = String(value);
  const day = /^(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
  if (day && !validDay(day)) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * Tri-state checks: unknown metadata must not bypass an explicit constraint
 * (upstream results.js filterVerified). `check` returns true/false/null;
 * null (cannot verify) counts the row unknown and DROPS it.
 */
export function filterVerified<T>(
  rows: readonly T[],
  check: (row: T) => boolean | null,
): { items: T[]; unknown: number; rejected: number } {
  let unknown = 0;
  let rejected = 0;
  const items = rows.filter((row) => {
    const result = check(row);
    if (result == null) unknown++;
    if (result !== true) rejected++;
    return result === true;
  });
  return { items, unknown, rejected };
}

// ── Snowflake ──

const DAY = 86_400_000;
const X_EPOCH = 1288834974657n;
const METRICS = ['likes', 'reposts', 'replies', 'views'] as const;
const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : v != null ? [v as T] : []);
const nonempty = (v: unknown): boolean => v !== undefined && v !== null && v !== '';

/** Exact public X URL syntax. URL identity alone does not verify its author. */
export function xSourceIdentity(value: string): { id?: string; username?: string } {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port || !['http:', 'https:'].includes(url.protocol))
      return {};
    const identity = xIdentity(value);
    if (identity.id && !/^\d{1,19}$/.test(identity.id)) return {};
    // A malformed handle must not become a valid anonymous /i/status identity.
    const handle = /^\/([^/]+)\/status\//.exec(url.pathname)?.[1];
    if (handle && handle !== 'i' && !normalizeHandle(handle)) return {};
    return identity;
  } catch (err) {
    getLogger().warn(
      { value: value.slice(0, 160), err: err instanceof Error ? err.message : String(err) },
      'searchBoostXPipeline: failed parsing X source URL identity',
    );
    return {};
  }
}

/** Responses user-search citations commonly identify users by numeric ID. */
export function xUserCitationId(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      url.port ||
      !['https:', 'http:'].includes(url.protocol) ||
      !/^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/i.test(url.hostname)
    )
      return undefined;
    return /^\/i\/user\/(\d{1,19})\/?$/.exec(url.pathname)?.[1];
  } catch (err) {
    getLogger().warn(
      { value: value.slice(0, 160), err: err instanceof Error ? err.message : String(err) },
      'searchBoostXPipeline: failed parsing X user citation URL',
    );
    return undefined;
  }
}

export interface XMetadataTrust {
  author?: 'platform';
  /** Profile URL identity is distinct from independently verified post authors. */
  profile?: 'platform' | 'provider-citation' | 'index';
  date?: 'platform' | 'snowflake';
  text?: 'platform' | 'model-summary' | 'index-snippet';
  fields?: 'platform';
}

/** Modern Snowflake IDs carry the posting time; old sequential IDs do not. */
export function snowflakeDate(id: unknown): string | undefined {
  if (!/^\d{15,19}$/.test(String(id))) return undefined;
  const n = BigInt(String(id));
  if (n > 9223372036854775807n) return undefined;
  const ms = Number((n >> 22n) + X_EPOCH);
  if (ms > Date.now() + DAY) return undefined;
  return new Date(ms).toISOString();
}

function metric(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (String(value).trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export interface XPostInput {
  id?: unknown;
  author?: unknown;
  username?: unknown;
  text?: unknown;
  snippet?: unknown;
  url?: unknown;
  created_at?: unknown;
  lang?: unknown;
  media?: unknown;
  in_reply_to?: unknown;
  engines?: unknown;
  engineRanks?: unknown;
  provenance?: unknown;
  [key: string]: unknown;
}

export interface XPost {
  id: string;
  author?: string;
  username?: string;
  text: string;
  url: string;
  created_at?: string;
  likes?: number;
  reposts?: number;
  replies?: number;
  views?: number;
  engines?: string[];
  engineRanks?: Record<string, number>;
  provenance?: {
    engine?: string;
    rank?: number;
    variant?: string;
    url?: string;
    title?: string;
    snippet?: string;
    published?: string;
  }[];
  lang?: string;
  media?: string[];
  in_reply_to?: string;
  metadataTrust?: XMetadataTrust;
}

export function normalizePosts(raw: unknown): XPost[] {
  return asArray<XPostInput>(raw).flatMap((p) => {
    if (!p || typeof p !== 'object') return [];
    const identity = xSourceIdentity(String(p.url ?? ''));
    if (p.url && !identity.id) return []; // supplied non-post URLs cannot lend identity to a fabricated id
    // A URL is stronger evidence than a model-provided id/handle.
    const id = identity.id;
    if (!id) return []; // profile/search links are not posts
    const trust = (p.metadataTrust ?? {}) as XMetadataTrust;
    const username = trust.author === 'platform' ? normalizeHandle(p.username) : '';
    const out: XPost = {
      id,
      ...(trust.author === 'platform' && nonempty(p.author)
        ? { author: String(p.author) }
        : username
          ? { author: username }
          : {}),
      ...(username ? { username } : {}),
      text: String(p.text ?? p.snippet ?? ''),
      url: identity.id ? String(p.url) : `https://x.com/i/status/${id}`,
      metadataTrust: { ...trust },
    };
    const snowflake = snowflakeDate(id);
    const createdAt = snowflake || (trust.date === 'platform' ? isoDate(p.created_at) : undefined);
    if (snowflake) out.metadataTrust!.date = 'snowflake';
    if (createdAt) out.created_at = createdAt;
    for (const key of METRICS) {
      const n = trust.fields === 'platform' ? metric(p[key]) : undefined;
      if (n !== undefined) out[key] = n;
    }
    if (Array.isArray(p.engines))
      out.engines = [
        ...new Set((p.engines as unknown[]).filter((e): e is string => typeof e === 'string')),
      ];
    if (p.engineRanks && typeof p.engineRanks === 'object') {
      const ranks: Record<string, number> = {};
      for (const [e, r] of Object.entries(p.engineRanks as Record<string, unknown>)) {
        if (out.engines?.includes(e) && typeof r === 'number' && Number.isSafeInteger(r) && r >= 1)
          ranks[e] = r;
      }
      out.engineRanks = ranks;
    }
    if (Array.isArray(p.provenance)) {
      out.provenance = (p.provenance as NonNullable<XPost['provenance']>).map((entry) => ({
        ...entry,
      }));
    }
    if (trust.fields === 'platform' && p.lang) out.lang = String(p.lang).toLowerCase();
    if (trust.fields === 'platform' && Array.isArray(p.media) && (p.media as unknown[]).length) {
      out.media = (p.media as unknown[]).filter((m): m is string => typeof m === 'string');
    }
    if (trust.fields === 'platform' && /^\d{1,19}$/.test(String(p.in_reply_to)))
      out.in_reply_to = String(p.in_reply_to);
    return [out];
  });
}

export interface XUserInput {
  id?: unknown;
  name?: unknown;
  username?: unknown;
  bio?: unknown;
  url?: unknown;
  followers?: unknown;
  following?: unknown;
  verified?: unknown;
  created_at?: unknown;
  recent_posts?: unknown;
  [key: string]: unknown;
}

export interface XUser {
  id: string;
  name: string;
  username: string;
  bio: string;
  url: string;
  recent_posts: XPost[];
  followers?: number;
  following?: number;
  verified?: boolean;
  created_at?: string;
  metadataTrust?: XMetadataTrust;
}

export function normalizeUsers(raw: unknown): XUser[] {
  return asArray<XUserInput>(raw).flatMap((u) => {
    if (!u || typeof u !== 'object') return [];
    const identity = xSourceIdentity(String(u.url ?? ''));
    const profileId = xUserCitationId(String(u.url ?? ''));
    const trust = (u.metadataTrust ?? {}) as XMetadataTrust;
    const username =
      (!identity.id && identity.username) ||
      (trust.author === 'platform' ? normalizeHandle(u.username) : '');
    if (!username && !profileId) return [];
    const out: XUser = {
      id: profileId ?? String(u.id ?? ''),
      name: trust.author === 'platform' ? String(u.name ?? username) : username || 'X 用户',
      username,
      bio: String(u.bio ?? ''),
      url:
        profileId || (!identity.id && identity.username)
          ? String(u.url)
          : `https://x.com/${username}`,
      recent_posts: normalizePosts(u.recent_posts),
      metadataTrust: { ...trust },
    };
    for (const key of ['followers', 'following'] as const) {
      const n = trust.fields === 'platform' ? metric(u[key]) : undefined;
      if (n !== undefined) out[key] = n;
    }
    if (trust.fields === 'platform' && typeof u.verified === 'boolean') out.verified = u.verified;
    const createdAt = trust.date === 'platform' ? isoDate(u.created_at) : undefined;
    if (createdAt) out.created_at = createdAt;
    return [out];
  });
}

// ── Date boundaries ──

/**
 * xAI date semantics (official Responses x_search): YYYY-MM-DD in UTC,
 * from_date inclusive start-of-day, to_date EXCLUSIVE end. Full ISO8601
 * timestamps with timezone are accepted too (upstream boundary()).
 */
export function boundary(value: unknown, name: string, _end = false): number | undefined {
  if (!value) return undefined;
  const text = String(value);
  const ms = Date.parse(text);
  if (
    !Number.isFinite(ms) ||
    !/^\d{4}-\d{2}-\d{2}(?:$|T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$)/.test(
      text,
    ) ||
    new Date(Date.parse(text.slice(0, 10))).toISOString().slice(0, 10) !== text.slice(0, 10)
  ) {
    throw new Error(
      `x_search: invalid ${name}; use YYYY-MM-DD or an ISO8601 timestamp with timezone`,
    );
  }
  // Callers compare to_date with <, including its UTC start-of-day.
  return ms;
}

// ── Query metadata operators (local verification of verifiable operators) ──

type Check = (p: XPost) => boolean | null;
const all =
  (checks: readonly Check[]): Check =>
  (p) => {
    const values = checks.map((check) => check(p));
    return values.includes(false) ? false : values.includes(null) ? null : true;
  };
const negate =
  (check: Check): Check =>
  (p) => {
    const value = check(p);
    return value === null ? null : !value;
  };
const any =
  (checks: readonly Check[]): Check =>
  (p) => {
    const values = checks.map((check) => check(p));
    return values.includes(true) ? true : values.includes(null) ? null : false;
  };
const fieldCheck =
  (key: keyof XPost, test: (v: unknown) => boolean): Check =>
  (p) =>
    nonempty(p[key]) ? test(p[key]) : null;

/**
 * Small boolean parser for metadata operators, NOT a second relevance engine.
 * Quoted phrases stay opaque. Unrecognized terms remain provider-side; they
 * cannot safely be checked against truncated snippets or semantic matches.
 */
function queryCheck(query: unknown, warnings: Set<string>): Check {
  const tokens: string[] = String(query ?? '').match(/(?:[^\s()"]+|"[^"]*")+|[()]/g) ?? [];
  if (!tokens.length) return () => true;
  let index = 0;
  let opaqueTerms = 0;
  function atom(token: string): Check {
    const match = /^(-?)(from|since|until|min_faves|min_retweets|min_replies|lang):(.*)$/i.exec(
      token,
    );
    if (!match) {
      opaqueTerms++;
      if (/^-?[a-z_]+:/i.test(token)) {
        warnings.add(
          `Query operator ${token.split(':')[0]}: is provider-side only; not locally verified.`,
        );
      }
      return () => true;
    }
    const [, negated, op0, rawValue] = match;
    const value = rawValue.replace(/^"([^"]*)"$/, '$1');
    if (!value) throw new Error(`x_search: missing ${op0}: value`);
    const op = op0.toLowerCase();
    let check: Check;
    if (op === 'from') {
      const handle = normalizeHandle(value);
      if (!handle) throw new Error(`x_search: invalid from: handle ${value}`);
      check = fieldCheck('username', (v) => v === handle);
    } else if (op === 'since' || op === 'until') {
      const ms = boundary(value, `${op}:`);
      check = fieldCheck('created_at', (v) =>
        op === 'since' ? Date.parse(String(v)) >= ms! : Date.parse(String(v)) < ms!,
      );
    } else if (op === 'lang') {
      check = fieldCheck('lang', (v) => v === value.toLowerCase());
    } else {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new Error(`x_search: invalid ${op}: threshold`);
      const key = { min_faves: 'likes', min_retweets: 'reposts', min_replies: 'replies' }[
        op
      ] as keyof XPost;
      check = fieldCheck(key, (v) => (v as number) >= Number(value));
    }
    return negated ? negate(check) : check;
  }
  function conjunction(): Check {
    const checks: Check[] = [];
    let needsTerm = true;
    while (index < tokens.length && tokens[index] !== ')' && tokens[index] !== 'OR') {
      let token = tokens[index++]!;
      if (token === 'AND') {
        if (needsTerm) throw new Error('x_search: missing query operand');
        needsTerm = true;
        continue;
      }
      const negativeGroup = token === '-' && tokens[index] === '(';
      if (negativeGroup) token = tokens[index++]!;
      if (token === '(') {
        const opaqueBefore = opaqueTerms;
        const group = disjunction();
        if (negativeGroup && opaqueTerms !== opaqueBefore) {
          warnings.add(
            'Negated groups containing text or unsupported operators remain provider-side; not locally verified.',
          );
          checks.push(() => true);
        } else checks.push(negativeGroup ? negate(group) : group);
        if (tokens[index++] !== ')') throw new Error('x_search: unbalanced query parentheses');
      } else checks.push(atom(token));
      needsTerm = false;
    }
    if (needsTerm) throw new Error('x_search: missing query operand');
    return all(checks);
  }
  function disjunction(): Check {
    const checks = [conjunction()];
    while (tokens[index] === 'OR') {
      index++;
      checks.push(conjunction());
    }
    return any(checks);
  }
  // Ordinary text/code such as async() need not obey metadata grammar.
  if (
    !tokens.some((t) => /^-?(from|since|until|min_faves|min_retweets|min_replies|lang):/i.test(t))
  ) {
    tokens.forEach(atom);
    return () => true;
  }
  const check = disjunction();
  if (index !== tokens.length) throw new Error('x_search: unbalanced query parentheses');
  if (tokens.includes('OR')) {
    warnings.add(
      'OR is evaluated locally for metadata operators; text/relevance branches remain provider-side.',
    );
  }
  return check;
}

// ── Merge ──

interface PipelineRow {
  source: string;
  item: XPost | XUser;
}

/** Merge before filtering so another source can fill missing author/date/counts. */
function dedupe(rows: readonly PipelineRow[], userMode: boolean): PipelineRow[] {
  return dedupeBy(
    rows,
    (row) =>
      userMode ? (row.item as XUser).username || `id:${row.item.id}` : (row.item as XPost).id,
    (prior, row) => {
      const priorItem = prior.item as unknown as Record<string, unknown>;
      const rowItem = row.item as unknown as Record<string, unknown>;
      const priorTextVerified = prior.item.metadataTrust?.text === 'platform';
      const rowTextVerified = row.item.metadataTrust?.text === 'platform';
      const priorProfile = prior.item.metadataTrust?.profile;
      const rowProfile = row.item.metadataTrust?.profile;
      const priorBio = (prior.item as XUser).bio;
      const rowBio = (row.item as XUser).bio;
      const useRowBio = rowTextVerified || (!priorTextVerified && !nonempty(priorBio));
      const bioTrust = useRowBio ? row.item.metadataTrust?.text : prior.item.metadataTrust?.text;
      for (const [k, v] of Object.entries(rowItem)) {
        if (k === 'engineRanks' || k === 'provenance' || (userMode && k === 'recent_posts'))
          continue;
        if ((k === 'text' || (userMode && k === 'bio')) && priorTextVerified && !rowTextVerified)
          continue;
        if (k === 'text' && typeof v === 'string' && v.length > String(priorItem[k] ?? '').length)
          priorItem[k] = v;
        if (
          !nonempty(priorItem[k]) ||
          (Array.isArray(priorItem[k]) && !(priorItem[k] as unknown[]).length)
        )
          priorItem[k] = v;
      }
      const priorPost = prior.item as XPost;
      const rowPost = row.item as XPost;
      priorPost.metadataTrust = {
        ...priorPost.metadataTrust,
        ...rowPost.metadataTrust,
        ...(priorTextVerified || rowTextVerified ? { text: 'platform' as const } : {}),
      };
      if (rowPost.metadataTrust?.text === 'platform') priorPost.text = rowPost.text;
      if (userMode) {
        const profile = (['platform', 'provider-citation', 'index'] as const).find(
          (trust) => trust === priorProfile || trust === rowProfile,
        );
        if (profile) priorPost.metadataTrust.profile = profile;
        if (rowProfile === 'provider-citation' && (!priorProfile || priorProfile === 'index'))
          prior.item.url = row.item.url;
        (prior.item as XUser).bio = useRowBio ? rowBio : priorBio;
        if (bioTrust) priorPost.metadataTrust.text = bioTrust;
        else delete priorPost.metadataTrust.text;
      }
      if (userMode && row.item.metadataTrust?.author === 'platform')
        (prior.item as XUser).name = (row.item as XUser).name;
      if (rowPost.engineRanks) {
        priorPost.engineRanks = { ...(priorPost.engineRanks ?? {}) };
        for (const [engine, rank] of Object.entries(rowPost.engineRanks)) {
          priorPost.engineRanks[engine] = Math.min(priorPost.engineRanks[engine] ?? Infinity, rank);
        }
      }
      if (rowPost.provenance)
        priorPost.provenance = [...(priorPost.provenance ?? []), ...rowPost.provenance];
      if ((priorPost as XPost).engines || rowPost.engines) {
        priorPost.engines = [
          ...new Set([...((priorPost as XPost).engines ?? []), ...(rowPost.engines ?? [])]),
        ];
      }
      if (userMode) {
        (prior.item as XUser).recent_posts = [
          ...(prior.item as XUser).recent_posts,
          ...(row.item as XUser).recent_posts,
        ];
      }
      return prior;
    },
  );
}

// ── Pipeline factory ──

export interface XPipelineArgs {
  type: 'keyword' | 'semantic' | 'user' | 'thread';
  query?: string;
  username?: string;
  post_id?: string;
  max_results?: number;
  from_date?: string;
  to_date?: string;
  allowed_x_handles?: readonly string[];
  excluded_x_handles?: readonly string[];
  [key: string]: unknown;
}

export interface XPipelineResult {
  items: (XPost | XUser)[];
  results: number;
  xResults: number;
  engineResults: number;
  note?: string;
}

export interface XPipeline {
  params: XPipelineArgs & {
    allowed_x_handles: string[];
    excluded_x_handles: string[];
    username?: string;
  };
  searchQuery: string;
  candidateLimit: number;
  finish(
    batches: readonly { source: string; data: readonly unknown[] }[],
    opts?: { applyConstraints?: boolean; limitResults?: boolean },
  ): XPipelineResult;
}

export function createXPipeline(args: XPipelineArgs, limit = 5): XPipeline {
  if (!['keyword', 'semantic', 'user', 'thread'].includes(args.type))
    throw new Error('X 检索模式无效。');
  if (
    args.type === 'thread' &&
    !/^\d{1,19}$/.test(xSourceIdentity(args.post_id ?? '').id ?? args.post_id ?? '')
  )
    throw new Error('X 帖子 ID 无效。');
  for (const key of ['from_date', 'to_date'] as const) {
    if (args[key] && !/^\d{4}-\d{2}-\d{2}$/.test(args[key]!))
      throw new Error('X 日期须使用 YYYY-MM-DD。');
  }
  const bounded = resultLimit(limit, 30, 5);
  const warnings = new Set<string>();
  const params: XPipelineArgs & {
    allowed_x_handles: string[];
    excluded_x_handles: string[];
    username?: string;
  } = {
    ...args,
    allowed_x_handles: [],
    excluded_x_handles: [],
  };
  for (const key of ['allowed_x_handles', 'excluded_x_handles'] as const) {
    const values = asArray(args[key]);
    if (values.length > 20) throw new Error(`x_search: ${key} supports at most 20 handles`);
    const handles = values.map((v) => normalizeHandle(v));
    if (handles.some((h) => !h)) throw new Error(`x_search: invalid ${key}`);
    const unique = [...new Set(handles)];
    params[key] = unique;
    if (unique.length > 20) throw new Error(`x_search: ${key} supports at most 20 handles`);
  }
  if (params.allowed_x_handles.length && params.excluded_x_handles.length) {
    throw new Error(
      'x_search: allowed_x_handles and excluded_x_handles are mutually exclusive — pass only one',
    );
  }
  if (nonempty(args.username)) {
    params.username = normalizeHandle(args.username);
    if (!params.username) throw new Error('x_search: invalid username');
  }
  if (params.type === 'keyword' && !String(params.query ?? '').trim() && params.username) {
    params.query = `from:${params.username}`;
  }
  const start = boundary(args.from_date, 'from_date');
  const end = boundary(args.to_date, 'to_date', true);
  if (start !== undefined && end !== undefined && start >= end) {
    throw new Error('x_search: from_date must not be after to_date');
  }
  const authorChecks: Check[] = [];
  if (params.allowed_x_handles.length) {
    authorChecks.push((p) =>
      p.metadataTrust?.author === 'platform' && p.username
        ? params.allowed_x_handles.includes(p.username)
        : null,
    );
  }
  if (params.excluded_x_handles.length) {
    authorChecks.push((p) =>
      p.metadataTrust?.author === 'platform' && p.username
        ? !params.excluded_x_handles.includes(p.username)
        : null,
    );
  }
  if (params.username && ['keyword', 'semantic', 'user'].includes(params.type)) {
    authorChecks.push((p) =>
      p.metadataTrust?.author === 'platform' && p.username ? p.username === params.username : null,
    );
  }
  const authorCheck = all(authorChecks);
  const profileCheck = (user: XUser): boolean | null => {
    if (!params.username && !params.allowed_x_handles.length && !params.excluded_x_handles.length)
      return true;
    if (
      !user.username ||
      !['platform', 'provider-citation'].includes(user.metadataTrust?.profile ?? '')
    )
      return null;
    return (
      (!params.username || user.username === params.username) &&
      (!params.allowed_x_handles.length || params.allowed_x_handles.includes(user.username)) &&
      !params.excluded_x_handles.includes(user.username)
    );
  };
  const checks: Check[] = [authorCheck];
  if (start !== undefined)
    checks.push(fieldCheck('created_at', (v) => Date.parse(String(v)) >= start));
  if (end !== undefined) checks.push(fieldCheck('created_at', (v) => Date.parse(String(v)) < end));
  if (params.type === 'keyword') checks.push(queryCheck(params.query, warnings));
  const postCheck = all(checks);

  // Recall hints, not enforcement: engines need not understand X operators.
  const hints = [params.query ?? ''];
  if (params.username) hints.push(`from:${params.username}`);
  if (params.allowed_x_handles.length) {
    hints.push(`(${params.allowed_x_handles.map((h) => `from:${h}`).join(' OR ')})`);
  }
  hints.push(...params.excluded_x_handles.map((h) => `-from:${h}`));
  if (start !== undefined) hints.push(`since:${new Date(start).toISOString().slice(0, 10)}`);
  if (end !== undefined) {
    hints.push(`until:${new Date(end).toISOString().slice(0, 10)}`);
  }
  const searchQuery = hints.filter(Boolean).join(' ');
  const candidateLimit = Math.min(30, Math.max(bounded * 3, 10));

  return {
    params,
    searchQuery,
    candidateLimit,
    finish(batches, { applyConstraints = true, limitResults = true } = {}) {
      let unknown = 0;
      let rejected = 0;
      const verify = <T>(rows: readonly T[], check: (row: T) => boolean | null): T[] => {
        const out = filterVerified(rows, check);
        unknown += out.unknown;
        rejected += out.rejected;
        return out.items;
      };
      const userMode = params.type === 'user';
      // Attach ranks BEFORE normalization/filtering/dedupe; never use merged rank
      // as if each contributing provider returned the same original position.
      const rows = dedupe(
        batches.flatMap(({ source, data }) => {
          // Attach ranks BEFORE normalization (upstream x-pipeline.js): ranks
          // ride the input objects and SURVIVE normalizePosts/normalizeUsers;
          // dropped items simply never reach the merge, they do not renumber
          // the survivors (never use merged rank as if each provider returned
          // the same original position).
          const ranked = asArray<Record<string, unknown>>(data)
            .slice(0, 30)
            .map((item, i) => {
              if (!item || typeof item !== 'object') return item;
              if (source === 'official') {
                return {
                  ...item,
                  engines: ['x-official'],
                  engineRanks: { 'x-official': i + 1 },
                  provenance: undefined,
                };
              }
              if (
                source === 'engines' &&
                !(Array.isArray(item.engines) && (item.engines as unknown[]).length)
              ) {
                return { ...item, engines: ['x-fallback'], engineRanks: { 'x-fallback': i + 1 } };
              }
              return item;
            });
          return (userMode ? normalizeUsers(ranked) : normalizePosts(ranked)).map((item) => ({
            source,
            item,
          }));
        }),
        userMode,
      );
      const filtered = applyConstraints
        ? verify(rows, ({ item }) =>
            userMode ? profileCheck(item as XUser) : postCheck(item as XPost),
          )
        : rows;
      if (userMode && applyConstraints) {
        for (const { item } of filtered) {
          const user = item as XUser;
          user.recent_posts = verify(
            dedupe(
              user.recent_posts.map((post) => ({ source: 'engines', item: post })),
              false,
            ).map(({ item: post }) => post as XPost),
            postCheck,
          ).slice(0, bounded);
        }
      }
      const kept = filtered.slice(0, limitResults ? bounded : 30);
      const notes = [...warnings];
      if (unknown)
        notes.push(`${unknown} candidate(s) omitted: missing metadata required to verify filters.`);
      if (rejected) notes.push(`${rejected} candidate(s) removed by local filters.`);
      return {
        items: kept.map(({ item }) => item),
        results: kept.length,
        xResults: kept.filter(({ source }) => source === 'official').length,
        engineResults: kept.filter(({ source }) => source === 'engines').length,
        ...(notes.length ? { note: notes.join(' ') } : {}),
      };
    },
  };
}
