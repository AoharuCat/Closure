/**
 * SearchBoost X credential-free fallback (10-11-search-boost-x child).
 *
 * Faithful TS port of the request/parse seams of vendored
 * `upstream/x/xfallback.js` (guest GraphQL, oEmbed, hit→post projection).
 * Host boundary differences (audited in the vendor README):
 *
 *   - `xfetch` (upstream Undici IPv4 dispatcher) → the INJECTED bounded
 *     research HTTP seam — same research session, SSRF guard, 2 MiB cap and
 *     the SHARED run bounds (every guest/bundle/oEmbed call counts against
 *     the run's physical budget);
 *   - guest token cache is IN-MEMORY (2h TTL) — upstream's disk cache under
 *     a home config dir is NOT ported (no FS writes);
 *   - `webSearch` stays injected (the host routes it through the shared
 *     fusion run under the SAME bounds).
 *
 * Routing (upstream contract):
 *   keyword/semantic → multi-engine site:x.com candidates → oEmbed full-text
 *                      for the top ≤2 status URLs;
 *   user             → guest GraphQL profile + optional timeline; engines
 *                      profile links when guest fails (a guest failure is
 *                      NEVER proof the user has no posts);
 *   thread           → oEmbed single post (anonymous coverage = one post,
 *                      never presented as a full conversation).
 */
import { parse } from 'node-html-parser';
import { normalizeHandle } from './searchBoostFusion';
import { xSourceIdentity as xIdentity } from './searchBoostXPipeline';
import type { SearchBoostHttpFn } from './searchBoostEngines';
import { normalizePosts, type XPost } from './searchBoostXPipeline';

const UA_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36';

/** Public web bearer shipped by x.com's own JS — not a secret (upstream constant). */
const WEB_BEARER =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

/** Feature-flag blob required by these operations (validated upstream subset). */
const FEATURES: Record<string, boolean> = {
  rweb_tipjar_consumption_enabled: true,
  responsive_web_graphql_exclude_directive_enabled: true,
  verified_phone_label_enabled: false,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_timeline_navigation_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  c9s_tweet_anatomy_moderator_badge_enabled: true,
  tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  tweet_awards_web_tipping_enabled: false,
  responsive_web_media_download_video_enabled: false,
  profile_label_improvements_pcf_label_in_profile_enabled: false,
  longform_notetweets_consumption_enabled: true,
  responsive_web_enhance_cards_enabled: false,
  responsive_web_twitter_article_tweet_consumption_enabled: true,
  articles_preview_enabled: true,
  responsive_web_edit_tweet_api_enabled: true,
  rweb_video_timestamps_enabled: false,
  responsive_web_grok_share_attachment_enabled: true,
  immersive_video_status_linkable_timestamps: false,
  responsive_web_grok_analyze_post_followups_enabled: true,
  responsive_web_grok_analysis_button_from_backend: true,
  responsive_web_grok_community_note_auto_translation_is_enabled: false,
  responsive_web_grok_show_grok_translated_post: false,
  responsive_web_grok_annotations_enabled: false,
  post_ctas_fetch_enabled: false,
  responsive_web_grok_imagine_annotation_enabled: true,
  responsive_web_grok_image_annotation_enabled: true,
  responsive_web_twitter_blue_verified_badge_is_enabled: true,
  responsive_web_grok_show_analysis_button: true,
  responsive_web_grok_show_trends_button: false,
  view_counts_everywhere_api_enabled: true,
};

// ── Guest token (in-memory cache — NO disk writes; host adaptation) ──

const GUEST_TTL_MS = 2 * 3600 * 1000;
let guestTokenCache = new WeakMap<SearchBoostHttpFn, { token: string; ts: number }>();

async function guestToken(http: SearchBoostHttpFn, signal?: AbortSignal): Promise<string> {
  const cached = guestTokenCache.get(http);
  if (cached?.token && Date.now() - cached.ts < GUEST_TTL_MS) {
    return cached.token;
  }
  const res = await http('https://api.x.com/1.1/guest/activate.json', {
    method: 'POST',
    headers: { authorization: `Bearer ${WEB_BEARER}`, 'user-agent': UA_CHROME },
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(`guest token mint failed: http ${res.status}`);
  let d: { guest_token?: unknown } | null = null;
  try {
    d = JSON.parse(await res.text()) as { guest_token?: unknown };
  } catch {
    d = null;
  }
  if (!d?.guest_token) throw new Error('guest token mint returned no token');
  const token = String(d.guest_token);
  guestTokenCache.set(http, { token, ts: Date.now() });
  return token;
}

function invalidateGuestToken(http: SearchBoostHttpFn): void {
  guestTokenCache.delete(http);
}

/** Test seam: clear the in-memory guest token. */
export function resetGuestTokenForTest(): void {
  guestTokenCache = new WeakMap();
}

// ── GraphQL (guest) — query ids rotate on X redeploys; self-heal on 404 ──

const USER_BY_SCREEN_NAME = 'Gb-d6r0vxPOADdG62OEBpQ';
const USER_TWEETS = 'SXVCYB8XHSS25nzIljNtZA';
const queryIds: Record<string, string> = {
  UserByScreenName: USER_BY_SCREEN_NAME,
  UserTweets: USER_TWEETS,
};

function graphqlUrl(op: string, variables: Record<string, unknown>): string {
  const qid = queryIds[op] ?? '';
  const params = new URLSearchParams({
    variables: JSON.stringify(variables),
    features: JSON.stringify(FEATURES),
  });
  return `https://x.com/i/api/graphql/${qid}/${op}?${params.toString()}`;
}

/**
 * Re-extract current query ids from x.com's JS bundles (≤6 bundles, every
 * fetch through the SHARED run bounds). Returns true if any were found.
 * bundleHttpGet: the host hands the abs.twimg.com bundle GET through the same
 * bounded seam (domain-spoofing check lives in the transport guard).
 */
export async function refreshQueryIds(
  http: SearchBoostHttpFn,
  bundleHttpGet: (
    url: string,
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; text: () => Promise<string> }>,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const page = await http('https://x.com/home', {
      headers: { 'user-agent': UA_CHROME },
      ...(signal ? { signal } : {}),
    });
    const html = await page.text();
    const bundles = [...html.matchAll(/src="(https:\/\/abs\.twimg\.com\/[^"]+\.js)"/g)]
      .map((m) => m[1]!)
      .slice(0, 6);
    let found = 0;
    for (const bundle of bundles) {
      const res = await bundleHttpGet(bundle, signal);
      if (!res.ok) continue;
      const js = await res.text();
      for (const m of js.matchAll(
        /"operationName":"(UserByScreenName|UserTweets)","queryId":"([A-Za-z0-9_-]+)"/g,
      )) {
        queryIds[m[1]!] = m[2]!;
        found++;
      }
      for (const m of js.matchAll(
        /"queryId":"([A-Za-z0-9_-]+)","operationName":"(UserByScreenName|UserTweets)"/g,
      )) {
        queryIds[m[2]!] = m[1]!;
        found++;
      }
    }
    return found > 0;
  } catch {
    return false;
  }
}

async function graphqlGet(
  http: SearchBoostHttpFn,
  bundleHttpGet: Parameters<typeof refreshQueryIds>[1],
  op: string,
  variables: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let token = await guestToken(http, signal);
  const headers = (): Record<string, string> => ({
    authorization: `Bearer ${WEB_BEARER}`,
    'x-guest-token': token,
    'x-twitter-client-language': 'en',
    referer: 'https://x.com/',
    'user-agent': UA_CHROME,
  });
  const attempt = async (): Promise<Record<string, unknown>> => {
    const res = await http(graphqlUrl(op, variables), {
      headers: headers(),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new Error(`graphql ${op} http ${res.status}`);
    return JSON.parse(await res.text()) as Record<string, unknown>;
  };
  try {
    return await attempt();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/404/.test(msg)) {
      // query id rotated → self-heal by re-extracting from x.com's JS bundles
      const refreshed = await refreshQueryIds(http, bundleHttpGet, signal);
      if (refreshed) return attempt();
    }
    if (/(401|403)/.test(msg)) {
      // guest token invalidated server-side → re-mint once and retry
      invalidateGuestToken(http);
      token = await guestToken(http, signal);
      return attempt();
    }
    throw err;
  }
}

// ── Pure parsers ──

/** "User:11348282" (base64) → "11348282"; digit-only input passes through. */
export function decodeUserId(b64: string): string {
  const s = String(b64);
  if (/^\d+$/.test(s)) return s;
  try {
    const decoded = Buffer.from(s, 'base64').toString('utf8');
    const m = /:(\d+)$/.exec(decoded);
    return m ? m[1]! : decoded;
  } catch {
    return s;
  }
}

export interface XGuestUser {
  id: string;
  name: string;
  username: string;
  bio: string;
  followers?: number;
  following?: number;
  verified: boolean;
  created_at: string;
  recent_posts: XPost[];
  metadataTrust?: XPost['metadataTrust'];
}

/**
 * New-shape UserByScreenName result (rest_id / profile_bio /
 * relationship_counts / verification) with legacy-shape fallback.
 */
export function parseUser(u: unknown): XGuestUser | null {
  if (!u || typeof u !== 'object') return null;
  const r = u as Record<string, any>;
  const core = r.core ?? {};
  const legacy = r.legacy ?? {};
  const rel = r.relationship_counts ?? {};
  const verif = r.verification ?? {};
  const verifInfo = r.verification_info ?? {};
  let id = String(r.rest_id ?? r.id ?? '');
  if (id && /^[A-Za-z0-9+/]+={0,2}$/.test(id) && !/^\d+$/.test(id)) id = decodeUserId(id);
  const followers = rel.followers ?? legacy.followers_count;
  const following = rel.following ?? legacy.friends_count;
  const username = normalizeHandle(core.screen_name ?? legacy.screen_name);
  if (!username) return null;
  return {
    id,
    name: String(core.name ?? legacy.name ?? ''),
    username,
    bio: String(r.profile_bio?.description ?? legacy.description ?? ''),
    ...(typeof followers === 'number' ? { followers } : {}),
    ...(typeof following === 'number' ? { following } : {}),
    verified: Boolean(
      r.is_blue_verified ??
        (verif.verified || verif.verified_type || verifInfo.is_identity_verified),
    ),
    created_at: String(core.created_at ?? legacy.created_at ?? ''),
    recent_posts: [],
    metadataTrust: {
      author: 'platform',
      profile: 'platform',
      date: 'platform',
      fields: 'platform',
      text: 'platform',
    },
  };
}

function tweetToPost(t: unknown): XPost | null {
  if (!t || typeof t !== 'object') return null;
  const r = t as Record<string, any>;
  const inner = r.__typename === 'TweetWithVisibilityResults' && r.tweet ? r.tweet : r;
  const legacy = inner.legacy ?? {};
  const userRes = inner.core?.user_results?.result;
  const userCore = userRes?.core ?? userRes?.legacy ?? {};
  const username = String(userCore.screen_name ?? '');
  const id = String(inner.rest_id ?? inner.id_str ?? legacy.id_str ?? '');
  const text = String(
    inner.note_tweet?.note_tweet_results?.result?.text ?? legacy.full_text ?? legacy.text ?? '',
  );
  if (!id && !text) return null;
  const views = inner.views?.count;
  const media = (legacy.extended_entities?.media ?? [])
    .map((m: Record<string, unknown>) => (m.media_url_https ?? m.url) as string | undefined)
    .filter((m: string | undefined): m is string => Boolean(m));
  const num = (v: unknown): number | undefined => {
    if ((typeof v !== 'number' && typeof v !== 'string') || String(v).trim() === '')
      return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  return {
    id,
    author: userCore.name ?? username,
    ...(username ? { username } : {}),
    text,
    url: id
      ? username
        ? `https://x.com/${username}/status/${id}`
        : `https://x.com/i/status/${id}`
      : '',
    metadataTrust: { author: 'platform', date: 'platform', fields: 'platform', text: 'platform' },
    ...(num(legacy.favorite_count) !== undefined ? { likes: num(legacy.favorite_count) } : {}),
    ...(num(legacy.retweet_count) !== undefined ? { reposts: num(legacy.retweet_count) } : {}),
    ...(num(legacy.reply_count) !== undefined ? { replies: num(legacy.reply_count) } : {}),
    ...(num(views) !== undefined ? { views: num(views) } : {}),
    ...(legacy.created_at ? { created_at: String(legacy.created_at) } : {}),
    ...(legacy.lang ? { lang: String(legacy.lang) } : {}),
    ...(legacy.in_reply_to_status_id_str
      ? { in_reply_to: String(legacy.in_reply_to_status_id_str) }
      : {}),
    ...(media.length ? { media } : {}),
  };
}

/** Walk a UserTweets response and pull out timeline tweet posts (new-shape safe). */
export function parseTweets(d: unknown): XPost[] {
  const out: XPost[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    const r = node as Record<string, any>;
    if (r.entryType === 'TimelineTimelineItem' && r.itemContent?.itemType === 'TimelineTweet') {
      const post = tweetToPost(r.itemContent.tweet_results?.result);
      if (post) out.push(post);
      return;
    }
    // parsed JSON trees are acyclic — walk every key
    for (const k of Object.keys(r)) walk(r[k]);
  };
  walk(d);
  return out;
}

// ── oEmbed ──

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  trade: '™',
  copy: '©',
  reg: '®',
};

const decodeEntities = (s: unknown): string =>
  String(s ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return _m;
      }
    })
    .replace(/&#(\d+);/g, (_m, n: string) => {
      try {
        return String.fromCodePoint(Number(n));
      } catch {
        return _m;
      }
    })
    .replace(/&([a-z0-9]+);/gi, (m, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? m);

/** Extract readable text from the oEmbed `html` blockquote. */
export function parseOEmbedHtml(html: unknown): string {
  const paragraph = parse(String(html ?? '')).querySelector('blockquote > p');
  if (!paragraph) return '';
  paragraph.querySelectorAll('script,style').forEach((node) => node.remove());
  return decodeEntities(paragraph.innerHTML.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Full text of one post via publish.x.com oEmbed (zero auth). Returns null on
 * failure. Engagement metrics are UNKNOWN on this route — they stay missing
 * (never 0); author/date come from the oEmbed wrapper (platform-provided, a
 * higher trust tier than model-generated JSON fields).
 */
export async function oembedPost(
  http: SearchBoostHttpFn,
  postId: string,
  signal?: AbortSignal,
): Promise<XPost | null> {
  const id = xIdentity(postId).id || (/^\d+$/.test(String(postId)) ? String(postId) : '');
  if (!id) throw new Error('oEmbed requires a numeric post id');
  const url = `https://x.com/i/status/${id}`;
  const oembedUrl = `https://publish.x.com/oembed?format=json&url=${encodeURIComponent(url)}`;
  const res = await http(oembedUrl, {
    headers: { 'user-agent': UA_CHROME },
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) return null;
  let d: Record<string, unknown> | null = null;
  try {
    d = JSON.parse(await res.text()) as Record<string, unknown>;
  } catch {
    d = null;
  }
  if (!d || typeof d !== 'object') return null;
  const text = parseOEmbedHtml(d.html ?? '');
  const handle = xIdentity(String(d.author_url ?? '')).username;
  if (!text) return null;
  return {
    id,
    author: typeof d.author_name === 'string' ? d.author_name : undefined,
    ...(handle ? { username: handle } : {}),
    text,
    url: handle ? `https://x.com/${handle}/status/${id}` : url,
    metadataTrust: { ...(handle ? { author: 'platform' as const } : {}), text: 'platform' },
    media: [],
  };
}

// ── Fallback router ──

/** "Author on X: text" title → {author, text}. */
export function splitXTitle(title: unknown): { author?: string; text: string } {
  const m = /^(.+?)\s+on\s+X:\s*(.+)$/.exec(String(title ?? ''));
  if (m) return { author: m[1], text: m[2]!.replace(/^"|"$/g, '') };
  return { text: String(title ?? '') };
}

/** Engine hit → post candidate (title/snippet; oEmbed may upgrade it later). */
export function hitToPost(h: XDiscoveryHit): Record<string, unknown> {
  const title = h.title ?? h.snippet ?? '';
  const { text } = splitXTitle(title);
  const url = h.url ?? '';
  return {
    id: xIdentity(url).id ?? '',
    ...(h.engines ? { engines: h.engines } : {}),
    ...(h.engineRanks ? { engineRanks: h.engineRanks } : {}),
    ...(Array.isArray(h.provenance) ? { provenance: h.provenance } : {}),
    metadataTrust: { text: 'index-snippet' },
    text: text || (h.snippet ?? ''),
    url,
  };
}

export interface XDiscoveryHit {
  title?: string;
  snippet?: string;
  url?: string;
  engines?: string[];
  engineRanks?: Record<string, number>;
  published?: string;
  provenance?: XPost['provenance'];
}
export interface XDiscoveryState {
  status: 'success' | 'partial' | 'failed' | 'budget' | 'cancelled';
  failures?: { engine: string; reason: string; detail: string }[];
  warnings?: string[];
  unattempted?: string[];
}
export type XDiscoveryResult = XDiscoveryHit[] | (XDiscoveryState & { hits: XDiscoveryHit[] });
export interface XFallbackDeps {
  http: SearchBoostHttpFn;
  /** Host-injected web search (the shared fusion run, site-restricted upstream). */
  webSearch?: (query: string, limit: number) => Promise<XDiscoveryResult>;
  signal?: AbortSignal;
  /** Bundle GET for query-id self-heal (defaults to the same http seam). */
  bundleHttpGet?: (
    url: string,
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; text: () => Promise<string> }>;
}

export type XFallbackOutcome =
  | {
      ok: true;
      type: 'keyword' | 'semantic' | 'user' | 'thread';
      data: unknown[];
      via: 'oembed' | 'guest-graphql' | 'engines' | 'engines+oembed';
      enhancement?: { attempted: number; failed: number };
      discovery?: XDiscoveryState;
    }
  | { ok: false; error: string; discovery?: XDiscoveryState };

function discoveryResult(result: XDiscoveryResult): {
  hits: XDiscoveryHit[];
  discovery: XDiscoveryState;
} {
  if (Array.isArray(result)) return { hits: result.slice(0, 30), discovery: { status: 'success' } };
  const { hits, ...discovery } = result;
  return { hits: hits.slice(0, 30), discovery };
}
function discoveryFailure(discovery: XDiscoveryState): string {
  return discovery.status === 'cancelled'
    ? '匿名索引检索已取消。'
    : discovery.status === 'budget'
      ? '匿名索引检索受本轮请求或时间预算限制。'
      : '匿名索引检索未能完成。';
}

/**
 * Credential-free fallback, routed by type (upstream fallbackXSearch). The
 * anonymous coverage limits are REAL: keyword/semantic return indexed
 * candidates (+≤2 oEmbed upgrades), user returns a guest profile with an
 * OPTIONAL timeline, thread returns ONE post. Semantic has NO independent
 * anonymous X index — callers must present the degradation.
 */
export async function fallbackXSearch(
  {
    type,
    query,
    username,
    post_id,
    limit = 3,
  }: { type: string; query?: string; username?: string; post_id?: string; limit?: number },
  deps: XFallbackDeps,
): Promise<XFallbackOutcome> {
  if (deps.signal?.aborted) return { ok: false, error: '匿名检索已取消。' };
  const max = Math.min(Math.max(limit ?? 3, 1), 30);
  // signal is advisory only — cancellation rides the shared run bounds.
  const bundleHttpGet =
    deps.bundleHttpGet ?? ((url: string, _signal?: AbortSignal) => deps.http(url, {}));

  // ---- thread: oEmbed (single post; engines cannot rebuild a thread tree) ----
  if (type === 'thread') {
    const id =
      xIdentity(post_id ?? '').id || (/^\d+$/.test(String(post_id)) ? String(post_id) : '');
    if (!id) return { ok: false, error: 'fallback thread requires post_id' };
    const post = await oembedPost(deps.http, id, deps.signal);
    if (!post) return { ok: false, error: 'fallback thread: oEmbed returned nothing' };
    return { ok: true, type: 'thread', data: [post], via: 'oembed' };
  }

  // ---- user: guest GraphQL (structured), then engines profile links ----
  if (type === 'user') {
    const handle = normalizeHandle(username ?? query);
    if (!handle) return { ok: false, error: 'fallback user requires username' };
    try {
      const user = await guestUser(deps.http, bundleHttpGet, handle, max, deps.signal);
      if (user) return { ok: true, type: 'user', data: [user], via: 'guest-graphql' };
    } catch {
      /* guest failed → engines (NOT proof the user has no posts) */
    }
    if (deps.signal?.aborted) return { ok: false, error: '匿名检索已取消。' };
    if (deps.webSearch) {
      try {
        const { hits, discovery } = discoveryResult(
          await deps.webSearch(`site:x.com ${handle}`, max),
        );
        if (
          discovery.status === 'cancelled' ||
          (hits.length === 0 && discovery.status !== 'success')
        )
          return { ok: false, error: discoveryFailure(discovery), discovery };
        const profiles = hits
          .slice(0, 30)
          .filter((h) => {
            const identity = xIdentity(h.url ?? '');
            return identity.username && !identity.id;
          })
          .map((h) => ({
            id: '',
            name: h.title ?? '',
            username: xIdentity(h.url ?? '').username,
            bio: '',
            recent_posts: [],
            url: h.url ?? '',
            metadataTrust: { profile: 'index', text: 'index-snippet' },
          }));
        return { ok: true, type: 'user', data: profiles, via: 'engines', discovery };
      } catch {
        /* engines down */
      }
    }
    return { ok: false, error: 'fallback user: guest GraphQL and engines both failed' };
  }

  // ---- keyword / semantic: engines → oEmbed enhancement ----
  const q = String(query ?? '').trim();
  if (!q) return { ok: false, error: `fallback ${type} requires query` };
  if (deps.webSearch) {
    try {
      const { hits, discovery } = discoveryResult(await deps.webSearch(q, max));
      if (discovery.status === 'cancelled' || (hits.length === 0 && discovery.status !== 'success'))
        return { ok: false, error: discoveryFailure(discovery), discovery };
      const posts = hits
        .filter((h) => xIdentity(h.url ?? '').id)
        .slice(0, 30)
        .map(hitToPost);
      if (posts.length) {
        // oEmbed enhancement: full text for the top 1-2 status URLs (parallel, best-effort)
        const targets = posts.filter((p) => p.id).slice(0, 2);
        let enhancementFailures = 0;
        const enhanced = await Promise.all(
          targets.map(async (p) => {
            try {
              const full = await oembedPost(deps.http, String(p.id), deps.signal);
              if (!full) {
                enhancementFailures++;
                return p;
              }
              return { ...p, ...full };
            } catch {
              enhancementFailures++;
              return p;
            }
          }),
        );
        const byId = new Map(enhanced.map((p) => [String(p.id), p]));
        const merged = posts.map((p) => (p.id ? (byId.get(String(p.id)) ?? p) : p));
        const upgraded = enhancementFailures < targets.length;
        // A failed optional enhancement never invalidates the base engine post:
        // the original text/source stays and the failure is reported (bounded).
        return {
          ok: true as const,
          type: type as 'keyword' | 'semantic',
          data: merged,
          via: upgraded ? ('engines+oembed' as const) : ('engines' as const),
          discovery,
          ...(targets.length
            ? { enhancement: { attempted: targets.length, failed: enhancementFailures } }
            : {}),
        };
      }
      return {
        ok: true as const,
        type: type as 'keyword' | 'semantic',
        data: [],
        via: 'engines' as const,
        discovery,
      };
    } catch {
      /* engines down */
    }
  }
  return { ok: false, error: `fallback ${type} found no results (multi-engine route unavailable)` };
}

/** Structured profile + recent timeline for one account (anonymous). */
export async function guestUser(
  http: SearchBoostHttpFn,
  bundleHttpGet: Parameters<typeof refreshQueryIds>[1],
  username: string,
  limit: number,
  signal?: AbortSignal,
): Promise<XGuestUser> {
  const handle = normalizeHandle(username);
  if (!handle) throw new Error('guestUser requires a username');
  const d1 = await graphqlGet(
    http,
    bundleHttpGet,
    'UserByScreenName',
    { screen_name: handle, withSafetyModeUserFields: true },
    signal,
  );
  const u = (d1 as { data?: { user?: { result?: unknown } } })?.data?.user?.result;
  if (!u) throw new Error(`guest GraphQL: user "${handle}" not found`);
  const user = parseUser(u);
  if (!user) throw new Error(`guest GraphQL: user "${handle}" unparsable`);
  try {
    const d2 = await graphqlGet(
      http,
      bundleHttpGet,
      'UserTweets',
      {
        userId: user.id,
        count: Math.min(Math.max(limit ?? 3, 1) * 3, 100),
        includePromotedContent: false,
        withQuickPromoteEligibilityTweetFields: true,
        withVoice: true,
        withVideos: true,
      },
      signal,
    );
    user.recent_posts = normalizePosts(parseTweets(d2)).slice(0, 30); // final constraints/limit belong to the pipeline
  } catch {
    /* timeline is optional — a missing timeline is NOT zero-posts proof */
  }
  return user;
}
