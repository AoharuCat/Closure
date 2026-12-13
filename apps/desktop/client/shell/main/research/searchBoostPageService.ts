/**
 * SearchBoost page read service (10-11 search-boost fetch child).
 *
 * Shared full-body reader behind `web_fetch` AND the online-material import:
 * guarded direct-first origin GET over the SAME Electron research session
 * (netFetch — per-hop public-URL guard, streaming 2 MiB body cap), at most
 * ONE same-session compatibility retry inside the 20 s origin stage, then an
 * OPTIONAL default-off anonymous Jina reader backup inside a 40 s overall
 * budget. The FULL cleaned body is cached (FIFO, 100 entries / 32 MiB / 24 h)
 * so focus/window reads and material imports never re-download; focus and
 * offset windows are pure read-time views of the cached body.
 *
 * Orchestration is ported from the vendored upstream fetch.js (search-boost
 * v0.2.4 @ a218d8a5; original byte-identical in
 * vendor/search-boost/upstream/fetch.js). Documented Closure deviations
 * (vendor/search-boost/README.md):
 *   - transport: upstream Undici+curl → Closure research-session netFetch
 *     with its own guard/cancel/2 MiB cap (NO external curl, no second
 *     route); the compatibility retry re-issues the GET on the SAME session
 *     for connection/body-interruption-class failures only.
 *   - MIME dispatch: upstream treats every origin body as HTML; Closure keeps
 *     its text/markdown/json/xml raw dispatch (Closure patch, research
 *     2026-10-11) and its existing PDF/image routes (upstream pdf.js parsing
 *     NOT adopted).
 *   - MoeSkin pre-unpack runs before HTML cleanup (Closure-specific, spec
 *     shell/research-network.md).
 *   - cache: upstream URL-only Map → Closure adds reader-policy scoping +
 *     session-bound exclusion (fail closed) + aggregate byte budget + FIFO
 *     eviction (upstream is also FIFO-by-insertion, NOT LRU — named
 *     truthfully here).
 *   - provenance: reader-declared URLs never replace the locally validated
 *     finalUrl and never create cache aliases (upstream alias bug fixed).
 *
 * Security invariants: caller abort / SSRF-guard / oversize are TERMINAL and
 * never trigger the reader; no secrets in keys/logs; the reader receives the
 * target URL only for eligible anonymous public targets.
 */
import { createHash } from 'node:crypto';
import { ResearchNetworkError } from './netFetch';
import { assertPublicHttpUrl, SsrfBlockedError, EngineGate } from './netGuard';
import {
  createSearchBoostRunBounds,
  searchBoostHttp,
  SearchBoostTransportError,
} from './searchBoostTransport';
import {
  binaryBodyReason,
  countWords,
  decodeWebBytes,
  looksBinaryType,
  looksLikePdf,
  preprocessPage,
  undecodableShare,
  unpackMoeSkinTemplate,
} from './searchBoostPagePreprocess';
import { queryTerms, collapseSpace } from './searchBoostFusion';
import { getResearchSession } from './researchSession';
import {
  fetchMediaWikiFastLane,
  type MediaWikiFastLaneResult,
} from './contentExtractors/mediaWikiFastLane';
import { extractContentWithDefuddle } from './contentExtractors/defuddleExtractor';
import { bm25ContentFilter } from './contentExtractors/crawl4aiFilters';
import {
  isManagedEngineReady,
  managedFetch,
  type ManagedFetchResult,
} from './contentExtractors/managedEngineBridge';

// ── Budgets (child design; host 2 MiB cap overrides upstream's 8 MB) ──

/** Raw download cap per physical GET (host policy — terminal when exceeded). */
export const PAGE_MAX_RAW_BYTES = 2 * 1024 * 1024;
/** Origin stage budget, shared by the direct GET and its one compatibility retry. */
export const PAGE_ORIGIN_STAGE_MS = 20_000;
/** Whole-call budget (origin stage + reader backup). */
export const PAGE_OVERALL_MS = 40_000;
/** Per-request HTTP deadline inside the remaining budget. */
export const PAGE_REQUEST_TIMEOUT_MS = 15_000;

// ── Full-body cache (FIFO, byte-budgeted, privacy-scoped) ──

export const PAGE_CACHE_TTL_MS = 24 * 3600 * 1000;
export const PAGE_CACHE_MAX_ENTRIES = 100;
export const PAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/** Upstream gate: bodies below this are not worth a cache slot (error shells). */
export const PAGE_CACHE_MIN_CHARS = 80;

interface PageCacheRecord {
  content: string;
  /**
   * Raw origin body for text-family reads (material title/author/date
   * extraction) — kept so cache-hit material imports keep full provenance.
   * Its bytes join the aggregate budget accounting.
   */
  rawBody?: string;
  /** Locally validated final/source URL (base for relative links). */
  url: string;
  fetchedAt: string;
  via: 'origin' | 'origin-retry' | 'reader';
  contentType: string;
  kind: SearchBoostPageKind;
  byteSize: number;
  ts: number;
  /** Every locally guarded hop of the storing read — hit-path cookie checks cover all of them. */
  guardedHops?: string[];
  limitation?: SearchBoostPageLimitation;
  readerEndpoint?: string;
  readerReportedSourceUrl?: string | null;
  /** All cache keys pointing at this record (requested + final aliases). */
  aliases: string[];
}

export interface SearchBoostPageCache {
  get(key: string): PageCacheRecord | undefined;
  /** Stores the record under EVERY key; aliases share one accounting slot. */
  set(keys: readonly string[], record: Omit<PageCacheRecord, 'aliases' | 'ts' | 'byteSize'>): void;
  size(): number;
  /** Sum of stored body bytes (aliases counted once). */
  bytes(): number;
  clear(): void;
}

/**
 * FIFO full-body cache: insertion-order eviction (NOT LRU — a get does not
 * refresh recency), 24 h TTL checked at read, aggregate byte budget enforced
 * at write by evicting oldest records until the new one fits.
 */
export function createSearchBoostPageCache(
  opts: { maxEntries?: number; maxBytes?: number; ttlMs?: number; now?: () => number } = {},
): SearchBoostPageCache {
  const maxEntries = opts.maxEntries ?? PAGE_CACHE_MAX_ENTRIES;
  const maxBytes = opts.maxBytes ?? PAGE_CACHE_MAX_BYTES;
  const ttlMs = opts.ttlMs ?? PAGE_CACHE_TTL_MS;
  const now = opts.now ?? Date.now;
  const records = new Map<string, PageCacheRecord>();
  const aliasToRecord = new Map<string, string>();

  const dropRecord = (id: string): void => {
    const rec = records.get(id);
    if (!rec) return;
    for (const alias of rec.aliases) aliasToRecord.delete(alias);
    records.delete(id);
  };

  return {
    get(key) {
      const id = aliasToRecord.get(key);
      if (!id) return undefined;
      const rec = records.get(id);
      if (!rec) return undefined;
      if (now() - rec.ts > ttlMs) {
        dropRecord(id);
        return undefined;
      }
      return rec;
    },
    set(keys, value) {
      if (maxEntries <= 0 || keys.length === 0) return;
      const byteSize =
        Buffer.byteLength(value.content, 'utf8') +
        (value.rawBody ? Buffer.byteLength(value.rawBody, 'utf8') : 0);
      if (byteSize > maxBytes) return; // a single body larger than the whole budget
      // Replace semantics when any key already exists: drop the old records
      // pointed at by these keys first (aliases move together).
      for (const key of keys) {
        const oldId = aliasToRecord.get(key);
        if (oldId) dropRecord(oldId);
      }
      // FIFO + byte budget: evict oldest until both limits admit the record.
      while (records.size >= maxEntries || sumBytes() + byteSize > maxBytes) {
        const oldest = records.keys().next().value;
        if (oldest === undefined) break;
        dropRecord(oldest);
      }
      const id = `rec:${now()}:${records.size}:${keys[0]}`;
      const rec: PageCacheRecord = { ...value, byteSize, ts: now(), aliases: [...keys] };
      records.set(id, rec);
      for (const key of keys) aliasToRecord.set(key, id);
    },
    size() {
      return records.size;
    },
    bytes() {
      return sumBytes();
    },
    clear() {
      records.clear();
      aliasToRecord.clear();
    },
  };

  function sumBytes(): number {
    let total = 0;
    for (const rec of records.values()) total += rec.byteSize;
    return total;
  }
}

/** Module-level shared cache (web_fetch + material import ride the same bodies). */
export const defaultSearchBoostPageCache = createSearchBoostPageCache();

// ── HTTP seam (same Electron research session) ──

export interface PageHttpResponse {
  status: number;
  ok: boolean;
  /** Last LOCALLY GUARDED hop URL (tracked by the transport's guard loop — never trusted from Response.url). */
  finalUrl: string;
  contentType: string;
  bytes: Uint8Array;
  setCookie: string[];
  cacheControl: string;
  vary: string | null;
  /** Every locally guarded hop (request URL, redirect legs, final) — cookie checks cover all of them. */
  guardedHops?: string[];
}

export interface PageHttpGetOpts {
  signal: AbortSignal;
  /** Deadline for the WHOLE request — headers AND the complete body read. */
  timeoutMs: number;
  allowlist: readonly string[];
  headers?: Record<string, string>;
  /**
   * Anonymous request (reader/relay hops): forwards `credentials:'omit'` to the
   * actual session.fetch so research-session cookies never ride the call.
   */
  anonymous?: boolean;
}

export type PageHttpGet = (url: string, opts: PageHttpGetOpts) => Promise<PageHttpResponse>;

/**
 * Shared per-host spacing for page GETs (mirror of the engine transport's
 * anti-ban hygiene; page reads are single-shot so no run-level budget applies).
 * `let` binding so the test seam can swap in a fresh gate.
 */
let pageHostGate = new EngineGate();

/** Test seam: swap in a fresh gate (fake-clock runs poison per-host marks). */
export function __resetPageHostGateForTests(): void {
  pageHostGate = new EngineGate();
}

/**
 * Default physical GET — delegates to the pools child's bounded transport
 * (searchBoostHttp), which owns exactly the properties this repair requires:
 *   - ONE deadline covering headers AND the eager bounded body read (its own
 *     timer + abort race — netFetch's timer covers headers only);
 *   - explicit response-stream cancel when the deadline/caller abort races a
 *     losing body read away;
 *   - finalUrl = last LOCALLY GUARDED hop (netFetch's manual redirect loop
 *     re-runs the guard per hop; Response.url is never trusted);
 *   - per-hop public-URL guard via the shared allowlist.
 */
export async function netPageHttpGet(url: string, opts: PageHttpGetOpts): Promise<HttpResponse2> {
  const bounds = createSearchBoostRunBounds({
    signal: opts.signal,
    gate: pageHostGate,
    allowlist: opts.allowlist,
    // One budget unit per PHYSICAL hop: the entry + up to 5 guarded redirect
    // legs (netFetch's manual loop) — the deadline (the caller's whole-request
    // budget) is the real bound; stage/overall math lives in the service.
    httpBudget: 1 + 5,
    groupDeadlineMs: opts.timeoutMs,
  });
  const res = await searchBoostHttp(
    bounds,
    url,
    {
      headers: opts.headers,
      ...(opts.anonymous ? { credentials: 'omit' as const } : {}),
    },
    { strictRedirect: true, maxBytes: PAGE_MAX_RAW_BYTES },
  );
  // The production transport ALWAYS buffers bytes inside its deadline; a
  // response view without bytes() would force a lazy text() read OUTSIDE the
  // deadline/abort race (and a lossy UTF-8 round-trip) — refuse it instead.
  if (!res.bytes) {
    throw new ResearchNetworkError('network', `页面传输层响应缺少字节视图（bytes()）：${url}`);
  }
  const bytes = res.bytes();
  return {
    status: res.status,
    ok: res.ok,
    finalUrl: res.finalUrl,
    contentType: res.header('content-type') ?? '',
    bytes,
    setCookie: res.setCookie(),
    cacheControl: res.header('cache-control') ?? '',
    vary: res.header('vary'),
    guardedHops: res.guardedHops?.() ?? [url, res.finalUrl],
  };
}

// HttpResponse2 alias keeps the public PageHttpResponse name stable for callers.
type HttpResponse2 = PageHttpResponse;

// ── Privacy context (root integration repair: identity-scoped cache) ──

// Opaque per-ACTUAL-Session identity for the cache context (in-process,
// non-secret). The repair brief requires the context to distinguish two
// DIFFERENT Session objects even when their resolveProxy output is identical
// — a route-only hash cannot. WeakMap: no reference retention; the identity
// is a sequence label (never a secret, never logged raw — it only folds into
// the context hash) and stays stable for the lifetime of the object.
const sessionIdentityLabels = new WeakMap<object, string>();
let nextSessionIdentitySeq = 0;
function sessionIdentityLabel(sessionObj: object): string {
  let label = sessionIdentityLabels.get(sessionObj);
  if (label === undefined) {
    nextSessionIdentitySeq += 1;
    label = `session-${nextSessionIdentitySeq}`;
    sessionIdentityLabels.set(sessionObj, label);
  }
  return label;
}

/**
 * Session/proxy context token for the cache identity: sha256 over the ACTUAL
 * session-object identity AND the ACTUAL resolveProxy route for the target
 * URL (reflects a different Session instance AND system/custom/off proxy AND
 * PAC per-URL routing changes) — the proxy string may carry credentials, so
 * only the hash ever enters keys/logs. Reads through the EXISTING research
 * session API (read-only). Unavailable/errored → null → FAIL CLOSED (no
 * cache read/write under an unknown context).
 */
export async function pageContextTokenForUrl(url: string): Promise<string | null> {
  try {
    const session = getResearchSession() as Electron.Session & {
      resolveProxy?: (url: string) => Promise<string>;
    };
    if (!session?.resolveProxy || typeof session.resolveProxy !== 'function') return null;
    const route = await session.resolveProxy(url);
    if (typeof route !== 'string' || !route) return null;
    // The token binds the ACTUAL session object identity AND the ACTUAL proxy
    // route for this URL: a different Session with an identical route string
    // is a different privacy context (distinct cookies/auth state), and a
    // proxy/PAC route change on the SAME session is too.
    return createHash('sha256')
      .update(`research|${sessionIdentityLabel(session)}|${route}`)
      .digest('hex')
      .slice(0, 24);
  } catch {
    return null;
  }
}

/**
 * Anonymous-context inspection via the EXISTING session API (read-only): any
 * cookie present for the target URL means the read is session-bound → not
 * anonymous → not cacheable, not reader-eligible (fail closed). When the API
 * is unavailable the answer is UNKNOWN → true (conservative).
 */
export async function sessionHasCookiesForUrl(url: string): Promise<boolean> {
  try {
    const session = getResearchSession() as Electron.Session & {
      cookies?: { get: (filter: { url: string }) => Promise<unknown[]> };
    };
    if (!session?.cookies || typeof session.cookies.get !== 'function') return true;
    const cookies = await session.cookies.get({ url });
    return Array.isArray(cookies) && cookies.length > 0;
  } catch {
    return true;
  }
}

/**
 * Cacheability of a `Vary` header (root integration repair): `*` and any
 * field outside the explicitly-safe set is request-sensitive → NOT cacheable.
 * Only `Accept-Encoding` (content negotiation done by the transport itself)
 * is safe; "all other values anonymous by default" is exactly the posture the
 * repair forbids.
 */
const SAFE_VARY_FIELDS = new Set(['accept-encoding']);

export function varyAllowsCaching(vary: string | null | undefined): boolean {
  if (vary === null || vary === undefined) return true;
  const fields = String(vary)
    .split(',')
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean);
  if (fields.length === 0) return true;
  return fields.every((f) => (f === '*' ? false : SAFE_VARY_FIELDS.has(f)));
}

/** Credential-suspect query keys — a URL carrying one is never cached. */
const CREDENTIAL_QUERY_RE =
  /(?:^|&)(?:token|tokens|access_token|apikey|api_key|key|secret|password|passwd|pass|session|sessionid|session_id|sid|auth|credential|credentials|signature|sig|jwt|code)=(?:[^&]*)/i;

export function hasCredentialSuspectQuery(url: URL): boolean {
  // url.search carries a leading '?' — strip it so the (?:^|&) anchors hit.
  const query = url.search.replace(/^\?/, '');
  return query.length > 0 && CREDENTIAL_QUERY_RE.test(query);
}

// ── Types ──

export type SearchBoostPageKind = 'html' | 'markdown' | 'text' | 'pdf' | 'image' | 'other';

export interface SearchBoostPageLimitation {
  kind: string;
  message: string;
}

export class SearchBoostPageError extends Error {
  public readonly httpStatus?: number;
  constructor(
    public readonly kind:
      | 'bad-url'
      | 'blocked'
      | 'abort'
      | 'oversize'
      | 'timeout'
      | 'tls'
      | 'http'
      | 'network'
      | 'unsupported'
      | 'empty',
    message: string,
    /** Terminal failures never trigger the reader backup. */
    public readonly terminal: boolean,
    options?: { cause?: unknown; httpStatus?: number },
  ) {
    super(message, options);
    this.name = 'SearchBoostPageError';
    if (options?.httpStatus !== undefined) this.httpStatus = options.httpStatus;
  }
}

export interface SearchBoostPageReadOpts {
  focus?: string;
  offset?: number;
  /** Model-facing window; Infinity = full cleaned body (material import). */
  windowChars?: number;
}

export interface SearchBoostPageServiceDeps {
  httpGet?: PageHttpGet;
  guard?: (url: string, allowlist: readonly string[]) => Promise<void>;
  allowlist?: readonly string[];
  cache?: SearchBoostPageCache;
  /** Anonymous-context check (default: research-session cookies for the URL). */
  hasSessionCookies?: (url: string) => Promise<boolean>;
  /**
   * Session/proxy context token for the cache identity (default:
   * resolveProxy route hash; null = UNKNOWN → fail closed, no cache).
   */
  pageContextToken?: (url: string) => Promise<string | null>;
  now?: () => number;
  /** Optional L0 MediaWiki fast-lane seam (default: enabled on production reads when no custom httpGet is injected). */
  mediaWikiFastLane?: (url: string, signal: AbortSignal) => Promise<MediaWikiFastLaneResult | null>;
  /** Optional L1 curl_cffi managed fetch seam for 403/503/WAF fallback. */
  managedFetchFallback?: (url: string, timeoutMs: number) => Promise<ManagedFetchResult | null>;
}

export interface SearchBoostOutlineHeading {
  readonly level: number;
  readonly title: string;
  readonly offset: number;
}

export interface SearchBoostPageReadResult {
  requestedUrl: string;
  /** Locally validated final URL (never replaced by reader declarations). */
  finalUrl: string;
  via: 'origin' | 'origin-retry' | 'reader' | 'cache' | 'render-fallback';
  kind: SearchBoostPageKind;
  contentType: string;
  /** Windowed content (focus applied BEFORE windowing). */
  content: string;
  wordCount: number;
  /** Cleaned full-body length AFTER focus filtering. */
  totalChars: number;
  /** Cleaned full-body length BEFORE focus filtering. */
  sourceTotalChars: number;
  filteredByFocus: boolean;
  focusMiss: boolean;
  offset: number;
  nextOffset: number | null;
  windowNote: string | null;
  /** Section headings with character offsets for long truncated documents (helps models jump instead of blind paging). */
  outline?: readonly SearchBoostOutlineHeading[];
  truncated: boolean;
  cacheHit: boolean;
  compatibilityRetry: boolean;
  fetchedAt: string | null;
  tookMs: number;
  limitation?: SearchBoostPageLimitation;
  /** Reader endpoint actually contacted (present iff the reader ran). */
  readerEndpoint?: string;
  /** URL Source declared by the reader wrapper (NOT locally validated). */
  readerReportedSourceUrl?: string | null;
  /**
   * Raw origin body for text-family reads (NOT cleaned; capped by the 2 MiB
   * download). Material metadata extraction (<title>/<meta>) consumes this so
   * the shared service costs no provenance quality. Absent for cache hits of
   * older entries / reader-only bodies.
   */
  rawBody?: string;
}

// ── Focus (lexical, code-aware — upstream fetch.js focusFilter + patch) ──

const FENCE_LINE_RE = /^([ \t]{0,3})(`{3,}|~{3,})(.*)$/;

function isFenceClose(line: string, char: string, len: number): boolean {
  return new RegExp(`^[ \\t]{0,3}${char}{${len},}[ \\t]*$`).test(line);
}

/**
 * Paragraph split that does NOT break inside fenced code blocks (Closure
 * patch over upstream `split(/\n{2,}/)`): a fenced block with blank lines
 * stays ONE paragraph so focus selection cannot return a code fragment
 * stripped of its fence context.
 */
export function splitParagraphsCodeAware(text: string): string[] {
  const lines = String(text ?? '').split('\n');
  const paras: string[] = [];
  let current: string[] = [];
  let fence: { char: string; len: number } | null = null;
  const flush = (): void => {
    const joined = current.join('\n');
    if (joined.trim()) paras.push(joined);
    current = [];
  };
  for (const line of lines) {
    if (fence) {
      current.push(line);
      if (isFenceClose(line, fence.char, fence.len)) fence = null;
      continue;
    }
    const open = FENCE_LINE_RE.exec(line);
    if (open && !(open[2]?.[0] === '`' && (open[3] ?? '').includes('`'))) {
      fence = { char: open[2]?.[0] ?? '`', len: open[2]?.length ?? 3 };
      current.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return paras;
}

/** Lexical focus + BM25 fit_markdown refinement on over-long noisy matches. */
export function focusFilter(text: string, focus: string | undefined): string {
  if (!focus) return text;
  const terms = queryTerms(focus);
  if (terms.length === 0) return text;
  const paras = splitParagraphsCodeAware(text);
  const selected = new Set<number>();
  for (let i = 0; i < paras.length; i++) {
    const lower = paras[i].toLowerCase();
    if (terms.some((term) => lower.includes(term))) {
      for (let j = Math.max(0, i - 1); j <= Math.min(paras.length - 1, i + 1); j++) selected.add(j);
    }
  }
  const lexical = [...selected]
    .sort((a, b) => a - b)
    .map((index) => paras[index])
    .join('\n\n');
  // When lexical focus on a very long document still yields >16K chars, refine via
  // Crawl4AI Okapi BM25ContentFilter for higher signal-to-noise fit_markdown.
  if (text.length >= 6_000 && lexical.length > 16_000) {
    const bm25 = bm25ContentFilter(text, focus, { includeNeighbors: true });
    if (bm25.hasMatch && bm25.fitMarkdown.length > 0 && bm25.fitMarkdown.length < lexical.length) {
      return bm25.fitMarkdown;
    }
  }
  return lexical;
}

// ── Windowing (upstream windowPageResult + long-page outline guidance) ──

/** Threshold above which truncated pages attach a section outline + anti-blind-paging guidance. */
export const LONG_PAGE_OUTLINE_MIN_CHARS = 24_000;
const MAX_OUTLINE_HEADINGS = 24;
const ATX_HEADING_PREFIX_RE = /^[ \t]{0,3}(#{1,4})[ \t]+/;
const OUTLINE_RAW_WINDOW_CHARS = 512;

/** Strip trailing CR, spaces/tabs, and optional closing `#` sequence in strict O(N) time. */
function stripTrailingHeadingHashes(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw.charCodeAt(end - 1);
    if (ch === 32 /* ' ' */ || ch === 9 /* '\t' */ || ch === 13 /* '\r' */) {
      end -= 1;
    } else {
      break;
    }
  }
  while (end > 0 && raw.charCodeAt(end - 1) === 35 /* '#' */) {
    end -= 1;
  }
  while (end > 0) {
    const ch = raw.charCodeAt(end - 1);
    if (ch === 32 /* ' ' */ || ch === 9 /* '\t' */ || ch === 13 /* '\r' */) {
      end -= 1;
    } else {
      break;
    }
  }
  return raw.slice(0, end);
}

/**
 * Strip Markdown inline links `[label](url)` in strict linear O(N) time without
 * regex backtracking (prevents O(N^2) ReDoS on pathological `[` sequences).
 */
function stripMarkdownLinksLinear(input: string): string {
  let out = '';
  let i = 0;
  const len = input.length;
  while (i < len) {
    const openBracket = input.indexOf('[', i);
    if (openBracket === -1) {
      out += input.slice(i);
      break;
    }
    if (openBracket > i) {
      out += input.slice(i, openBracket);
    }
    const closeBracket = input.indexOf(']', openBracket + 1);
    if (closeBracket === -1) {
      out += input.slice(openBracket);
      break;
    }
    if (
      closeBracket > openBracket + 1 &&
      closeBracket + 1 < len &&
      input.charCodeAt(closeBracket + 1) === 40 /* '(' */
    ) {
      const closeParen = input.indexOf(')', closeBracket + 2);
      if (closeParen === -1) {
        out += input.slice(openBracket);
        break;
      }
      if (closeParen > closeBracket + 2) {
        out += input.slice(openBracket + 1, closeBracket);
        i = closeParen + 1;
        continue;
      }
      // Empty `()` cannot satisfy a non-empty URL target; no earlier `[` can cross `closeBracket`.
      out += input.slice(openBracket, closeParen + 1);
      i = closeParen + 1;
      continue;
    }
    // Either `[]` or `]` not followed by `(`; no `[` inside `[openBracket, closeBracket)` can cross `closeBracket`.
    out += input.slice(openBracket, closeBracket + 1);
    i = closeBracket + 1;
  }
  return out;
}

/**
 * Extract Markdown ATX headings (`#`–`####`) with exact character offsets in `text`
 * (code-fence aware). Used for long pages so models can jump via `offset` or `focus`
 * instead of paging blindly through 150K+ encyclopedia articles.
 */
export function extractDocumentOutline(
  text: string,
  maxHeadings = MAX_OUTLINE_HEADINGS,
): SearchBoostOutlineHeading[] {
  const headings: SearchBoostOutlineHeading[] = [];
  if (!text || maxHeadings <= 0) return headings;
  const lines = text.split('\n');
  let charOffset = 0;
  let fence: { char: string; len: number } | null = null;
  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence.char, fence.len)) fence = null;
    } else {
      const open = FENCE_LINE_RE.exec(line);
      if (open && !(open[2]?.[0] === '`' && (open[3] ?? '').includes('`'))) {
        fence = { char: open[2]?.[0] ?? '`', len: open[2]?.length ?? 3 };
      } else {
        const prefixMatch = ATX_HEADING_PREFIX_RE.exec(line);
        if (prefixMatch) {
          const bounded = line.slice(
            prefixMatch[0].length,
            prefixMatch[0].length + OUTLINE_RAW_WINDOW_CHARS,
          );
          const stripped = stripTrailingHeadingHashes(bounded);
          const title = stripMarkdownLinksLinear(stripped).replace(/\s+/g, ' ').trim();
          if (title) {
            headings.push({
              level: prefixMatch[1]!.length,
              title: title.slice(0, 80),
              offset: charOffset,
            });
            if (headings.length >= maxHeadings) break;
          }
        }
      }
    }
    charOffset += line.length + 1;
  }
  return headings;
}

/** Apply the offset/width window to a full-body result. */
export function windowPageResult(
  result: Omit<
    SearchBoostPageReadResult,
    | 'content'
    | 'offset'
    | 'nextOffset'
    | 'windowNote'
    | 'outline'
    | 'truncated'
    | 'wordCount'
    | 'totalChars'
  > & {
    content: string;
    sourceTotalChars: number;
  },
  offset = 0,
  windowChars: number = result.content.length,
): SearchBoostPageReadResult {
  const full = String(result.content ?? '');
  const total = full.length;
  const start = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
  const width = Number.isFinite(windowChars) ? Math.max(1, Math.trunc(windowChars)) : total;
  const content = full.slice(start, Math.min(total, start + width));
  const end = start + content.length;
  const pastEnd = content.length === 0 && start >= total && total > 0;
  const nextOffset = !pastEnd && end < total ? end : null;
  const isLongTruncated = !pastEnd && nextOffset !== null && total >= LONG_PAGE_OUTLINE_MIN_CHARS;
  const outline = isLongTruncated ? extractDocumentOutline(full) : [];
  const remainingWindows = nextOffset !== null ? Math.ceil((total - end) / width) : 0;
  const windowNote = pastEnd
    ? `offset ${start} 已超过正文末尾（共 ${total} 字符）；不带 offset 重新调用可从头读取。`
    : isLongTruncated
      ? `第 ${start}–${end} 字符（共 ${total}，尚余约 ${remainingWindows} 屏）。【长文提示】请优先改用 focus="关键词" 定向筛选段落${outline.length > 0 ? '，或参照下方章节目录直接传目标 offset 跳读' : ''}，切勿连续多次按 offset=${nextOffset} 盲目翻完整个长页。`
      : nextOffset !== null
        ? `第 ${start}–${end} 字符（共 ${total}）；带 offset=${nextOffset} 再次调用可续读。`
        : null;
  return {
    ...result,
    content,
    wordCount: countWords(content),
    totalChars: total,
    offset: start,
    nextOffset,
    windowNote,
    ...(outline.length > 0 ? { outline } : {}),
    truncated: Boolean(result.limitation) || nextOffset !== null || start > 0,
  };
}

// ── MIME dispatch (Closure patch: keep the raw text family) ──

export function classifyPageBytes(contentType: string): SearchBoostPageKind {
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  // text/markdown stays in the RAW family: the previous web_fetch returned it
  // verbatim and the tool description keeps promising it; the markdown-format
  // cleanup runs only for READER-won bodies (format declared by the reader).
  if (
    mime === 'text/plain' ||
    mime === 'text/markdown' ||
    mime === 'text/x-markdown' ||
    mime === 'application/json' ||
    mime === 'text/json' ||
    mime === 'application/xml' ||
    mime === 'text/xml' ||
    mime === ''
  )
    return 'text';
  if (mime === 'application/pdf' || mime === 'application/x-pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  return 'other';
}

// ── Jina reader eligibility (conservative, documented) ──

export interface JinaEligibilityInput {
  /** The jinaFallbackEnabled user setting — the ONLY switch; nothing else can turn it on. */
  enabled: boolean;
  url: URL;
  /** Anonymous-context answer for the target URL (research-session cookies). */
  cookiesPresent: boolean;
  /** Origin HTTP status when a response arrived (auth walls reject the reader). */
  originStatus?: number;
}

export interface JinaEligibilityInputWithHost extends JinaEligibilityInput {
  /**
   * Host check for the reader hop: allowlisted local endpoints (searxng /
   * docParser origins) and private/loopback hosts must NEVER be forwarded to
   * the third-party reader even though the ORIGIN read may legitimately reach
   * them through the research allowlist (categorical AC: no private targets
   * to the reader). Supplied by the caller from the same allowlist.
   */
  allowlistHosts?: readonly string[];
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa'))
    return true;
  // Literal private/loopback/link-local IP ranges (v4 + common v6 forms).
  if (/^(?:127|10|0)\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (
    host === '::1' ||
    host === '[::1]' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80') ||
    (host.startsWith('[') && /(?:^|\.)(?:f[cd]|fe80)/i.test(host))
  )
    return true;
  return false;
}

/**
 * Hostname of an allowlist ENTRY. Bracketed IPv6 entries (`[::1]:8888`) must
 * be parsed between the brackets — `split(':')[0]` yields `'['` there, which
 * silently never matches anything (review round 2; both call sites).
 */
function allowlistEntryHost(entry: string): string {
  const e = entry.trim();
  if (e.startsWith('[')) return e.slice(1, Math.max(1, e.indexOf(']'))).toLowerCase();
  return e
    .split(':')[0]
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
}

export function jinaFallbackEligible(input: JinaEligibilityInputWithHost): {
  eligible: boolean;
  reason?: string;
} {
  if (!input.enabled) return { eligible: false, reason: 'reader-disabled' };
  if (input.url.username || input.url.password) return { eligible: false, reason: 'userinfo-url' };
  if (input.url.protocol !== 'http:' && input.url.protocol !== 'https:')
    return { eligible: false, reason: 'scheme' };
  if (input.url.search) return { eligible: false, reason: 'query-params' };
  if (input.cookiesPresent) return { eligible: false, reason: 'session-cookies' };
  if (input.originStatus === 401 || input.originStatus === 403)
    return { eligible: false, reason: 'auth-wall' };
  // Private/loopback hosts and allowlisted local endpoints are never sent to
  // the third-party reader (review finding: the origin guard deliberately
  // EXEMPTS allowlisted local origins — that exemption must not leak here).
  const host = input.url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isPrivateOrLocalHost(host)) return { eligible: false, reason: 'private-host' };
  if ((input.allowlistHosts ?? []).some((entry) => allowlistEntryHost(entry) === host)) {
    return { eligible: false, reason: 'allowlisted-local-endpoint' };
  }
  return { eligible: true };
}

/** Reader endpoint URL for an eligible target (query-free public URL). */
export function jinaReaderEndpointFor(url: URL): string {
  return `https://r.jina.ai/${encodeURIComponent(url.href)}`;
}

/**
 * Reader wrapper URL Source (upstream fetch.js readerSourceUrl): only the
 * pre-body metadata header, never an article-embedded line; the declared URL
 * is returned UNVALIDATED — callers must pass it through the same public-URL
 * policy before treating it as a link base, and it never replaces finalUrl.
 */
export function readerReportedSourceUrl(text: string): string | null {
  const header = String(text).split(/^Markdown Content:\s*$/m, 1)[0];
  if (header === text || header.length > 4096) return null;
  const value = /^URL Source:\s*(https?:\/\/[^\s]+)\s*$/m.exec(header)?.[1];
  return value ?? null;
}

// ── Transport-failure classification (root integration repair #3) ──

export type NetworkFailureClass = 'ssrf' | 'tls' | 'transient' | 'timeout' | 'unknown';

/**
 * Known TLS/certificate/policy error codes and message fragments — TERMINAL
 * (no retry, no relay). netFetch preserves the original cause chain, so the
 * walk covers err.cause.cause... as Electron/Chromium nests them. URLs are
 * STRIPPED from the chain text before matching (review finding: transport
 * messages embed the request URL — a host named `ssl.example.com` must never
 * make an ECONNRESET classify as TLS), and bare `/ssl/i`-style regexes are
 * deliberately absent: only unambiguous codes/phrases match.
 */
const TLS_MARKERS: readonly (string | RegExp)[] = [
  'ERR_TLS',
  'ERR_SSL',
  'ERR_CERT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_NOT_YET_VALID',
  'EPROTO',
  'EHANDSHAKE',
  'SSL_ERROR',
  /certificate/i,
  /self[- ]signed/i,
  /SSL routines/i,
];

/** Known safe transient connection/body failures — eligible for the ONE retry. */
const TRANSIENT_MARKERS: readonly string[] = [
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ERR_CONNECTION_CLOSED', // keep-alive reuse failure / mid-body truncation — connection class, not TLS policy
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'socket hang up',
];

function errorChain(err: unknown, depth = 0): string[] {
  if (depth > 6 || !err) return [];
  const parts: string[] = [];
  if (err instanceof Error) {
    parts.push(err.message);
    const code = (err as Error & { code?: string }).code;
    if (code) parts.push(code);
  } else if (typeof err === 'string') {
    parts.push(err);
  }
  const cause = (err as { cause?: unknown })?.cause;
  if (cause && cause !== err) parts.push(...errorChain(cause, depth + 1));
  return parts;
}

/** Error OBJECTS along the cause chain (bounded depth) — for instanceof checks. */
function errorObjects(err: unknown, depth = 0): Error[] {
  if (depth > 6 || !err) return [];
  const out: Error[] = err instanceof Error ? [err] : [];
  const cause = (err as { cause?: unknown })?.cause;
  if (cause && cause !== err) out.push(...errorObjects(cause, depth + 1));
  return out;
}

/**
 * Classify a transport failure CONSERVATIVELY (root repair): SSRF guard
 * refusals → terminal 'ssrf' (detected by INSTANCE through the cause chain —
 * netFetch wraps a guard SsrfBlockedError as reason='network', so a bare
 * top-level instanceof check misses it); TLS/cert/policy → terminal 'tls';
 * a known-safe transient code → 'transient' (the one retry); anything
 * unrecognized → 'unknown' — fail closed: no retry and no relay, never
 * "assumed eligible" because the bucket is 'network'.
 */
export function classifyNetworkFailure(err: unknown): NetworkFailureClass {
  if (errorObjects(err).some((e) => e instanceof SsrfBlockedError)) return 'ssrf';
  // URLs are stripped before marker matching — transport messages embed the
  // request URL, and a host like ssl.example.com must not skew the class.
  // The strip stops at parens/quotes: wrapper messages wrap the diagnostic in
  // （…）/…), and \S+ would eat the diagnostic along with the URL.
  const chain = errorChain(err)
    .join(' | ')
    .replace(/https?:\/\/[^\s()（）<>"']*/g, '«url»');
  if (!chain) return 'unknown';
  const upper = chain.toUpperCase();
  for (const marker of TLS_MARKERS) {
    if (typeof marker === 'string' ? upper.includes(marker.toUpperCase()) : marker.test(chain))
      return 'tls';
  }
  for (const marker of TRANSIENT_MARKERS) {
    if (upper.includes(marker.toUpperCase())) return 'transient';
  }
  return 'unknown';
}

// ── Main read pipeline ──

const READER_ENDPOINT_ORIGIN = 'https://r.jina.ai';

export interface ReadSearchBoostPageArgs extends SearchBoostPageReadOpts {
  /** The saved user setting — authority for the reader backup (default off). */
  jinaFallbackEnabled?: boolean;
  /** Caller cancellation — terminal; never triggers the reader backup. */
  signal?: AbortSignal;
}

/**
 * Read one page: privacy-context-scoped cache → guarded origin GET (+1
 * same-session compatibility retry for KNOWN TRANSIENT failures only) →
 * optional eligible anonymous reader. Throws typed
 * {@link SearchBoostPageError}; terminal kinds (blocked/abort/oversize/tls)
 * never reach the reader. Lifecycle: ONE outer finally detaches the caller
 * abort listener and clears the overall watchdog on every exit path.
 */
export async function readSearchBoostPage(
  rawUrl: string,
  args: ReadSearchBoostPageArgs & { allowlist?: readonly string[] },
  deps: SearchBoostPageServiceDeps = {},
): Promise<SearchBoostPageReadResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const httpGet = deps.httpGet ?? netPageHttpGet;
  const guard = deps.guard ?? assertPublicHttpUrl;
  const cache = deps.cache ?? defaultSearchBoostPageCache;
  const hasSessionCookies = deps.hasSessionCookies ?? sessionHasCookiesForUrl;
  const pageContextToken = deps.pageContextToken ?? pageContextTokenForUrl;
  const allowlist = args.allowlist ?? deps.allowlist ?? [];
  const jinaEnabled = args.jinaFallbackEnabled === true;
  const policyScope = jinaEnabled ? 'jina' : 'off';

  const target = String(rawUrl ?? '').trim();
  let requestUrl: URL;
  try {
    requestUrl = new URL(target);
  } catch {
    throw new SearchBoostPageError('bad-url', `URL 无法解析：${target}`, true);
  }
  if (requestUrl.protocol !== 'http:' && requestUrl.protocol !== 'https:') {
    throw new SearchBoostPageError(
      'bad-url',
      `仅支持 http/https 地址（收到 ${requestUrl.protocol}）`,
      true,
    );
  }
  if (requestUrl.username || requestUrl.password) {
    throw new SearchBoostPageError('bad-url', 'URL 携带用户凭据（userinfo），已拒绝', true);
  }

  // Caller-abort linkage (terminal; never falls back) + overall deadline.
  const callerAborted = (): boolean => args.signal?.aborted === true;
  const deadline = started + PAGE_OVERALL_MS;
  const controller = new AbortController();
  const onCallerAbort = (): void => controller.abort();
  if (args.signal) {
    if (args.signal.aborted) controller.abort();
    else args.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  // Overall watchdog: even a hung transport that ignored its per-request
  // deadline is cut at the 40 s whole-call budget (deadline-abort classifies
  // as timeout, never a late success/cache).
  let watchdogFired = false;
  const watchdog = setTimeout(
    () => {
      watchdogFired = true;
      controller.abort();
    },
    Math.max(1, PAGE_OVERALL_MS),
  );
  watchdog.unref?.(); // a parked watchdog must never hold the main process open
  const detach = (): void => {
    clearTimeout(watchdog);
    if (args.signal) args.signal.removeEventListener('abort', onCallerAbort);
  };

  // Pre-dispatch caller-abort gate (upstream fetch.js contract: cancel before
  // start is terminal — checked BEFORE the cache so a cancelled read never
  // returns content, cached or not).
  if (callerAborted()) {
    detach();
    throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true);
  }

  // ── Privacy-context-scoped cache lookup (root integration repair #2) ──
  // The key carries the ACTUAL session/proxy context (resolveProxy route hash
  // — proxy/PAC changes miss) plus the reader policy. The hit path re-runs
  // the guard and the cookie checks at BOTH locally relevant URLs: allowlist
  // revocation, DNS drift, or cookies arriving since the store all bypass.
  requestUrl.hash = '';
  // Abort raced (review finding: a hung resolveProxy/cookies/guard await must
  // never outlive the watchdog/caller abort — the read settles either way).
  // A genuine PROVIDER failure (no abort) is not a cancellation: the context
  // becomes UNKNOWN (fail closed for cache/relay), the read itself continues.
  let contextToken: string | null;
  try {
    contextToken = await abortRace(pageContextToken(requestUrl.href), controller);
  } catch (err) {
    if (controller.signal.aborted || watchdogFired) {
      detach();
      if (watchdogFired) {
        throw new SearchBoostPageError(
          'timeout',
          `整体读取预算（${PAGE_OVERALL_MS}ms）已耗尽，已中止。`,
          true,
          { cause: err },
        );
      }
      throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true, {
        cause: err,
      });
    }
    contextToken = null;
  }
  // Reader-enabled scopes also key on the reader ENDPOINT's own proxy route —
  // a PAC change that only re-routes r.jina.ai must invalidate relay bodies.
  // An abort during THIS await is never swallowed (review round 2: the old
  // .catch(() => null) let a post-abort read continue into unraced awaits);
  // a genuine provider failure marks the reader context unknown, and
  // reader-WON bodies are then not cached at all (symmetric fail-closed).
  let readerRouteToken: string | null = null;
  if (jinaEnabled && contextToken !== null) {
    try {
      readerRouteToken = await abortRace(
        pageContextToken(jinaReaderEndpointFor(requestUrl)),
        controller,
      );
    } catch (err) {
      if (controller.signal.aborted || watchdogFired) {
        detach();
        if (watchdogFired) {
          throw new SearchBoostPageError(
            'timeout',
            `整体读取预算（${PAGE_OVERALL_MS}ms）已耗尽，已中止。`,
            true,
            { cause: err },
          );
        }
        throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true, {
          cause: err,
        });
      }
      readerRouteToken = null;
    }
  }
  const readerContextUnknown = jinaEnabled && contextToken !== null && readerRouteToken === null;
  const cacheScope = `page:v2:${policyScope}:${contextToken ?? 'unknown'}${readerRouteToken !== null ? `:${readerRouteToken}` : ''}`;
  const cacheKey = `${cacheScope}:${requestUrl.href}`;

  let content = '';
  let via: 'origin' | 'origin-retry' | 'reader' = 'origin';
  let limitation: SearchBoostPageLimitation | undefined;
  let originStatus: number | undefined;
  let contentType = '';
  let kind: SearchBoostPageKind = 'text';
  let sourceUrl = target;
  let compatibilityRetry = false;
  let readerEndpoint: string | undefined;
  let readerReported: string | null | undefined;
  let rawBody: string | undefined;
  let originHeadersSessionBound = false;
  let readerHeadersSessionBound = false;
  let originGuardedHops: string[] = [];
  /** Unknown-class network failures fail closed: no retry, no relay. */
  let relayIneligible = false;

  const stageDeadline = Math.min(deadline, started + PAGE_ORIGIN_STAGE_MS);
  let originError: unknown = null;

  // ONE outer try/finally owns the whole read (origin + reader + cache) — the
  // caller-abort listener and watchdog live until the read truly ends; the
  // Jina fallback never runs detached from caller cancellation.
  try {
    if (contextToken !== null) {
      const cached = cache.get(cacheKey);
      if (cached) {
        const cachedOutcome = await abortRace(
          cachedHit(
            cached,
            target,
            requestUrl,
            allowlist,
            guard,
            hasSessionCookies,
            started,
            now,
            args,
          ),
          controller,
        );
        // Cancel-before-return contract: an abort landing during the hit
        // re-validation awaits never yields content, cached or not.
        if (callerAborted()) {
          throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true);
        }
        if (cachedOutcome) return cachedOutcome;
        // Privacy re-check failed (cookies arrived / guard revoked) — fall
        // through to a fresh read; the stale record stays but is bypassed.
      }
    }

    // Mapping try: L0 MediaWiki fast lane → L1 direct HTTP (+ curl_cffi WAF fallback)
    // → L2 Defuddle+Trafilatura+Crawl4AI extraction.
    try {
      let l0Handled = false;
      const useProductionFastLane =
        deps.mediaWikiFastLane !== undefined || deps.httpGet === undefined;
      if (useProductionFastLane && stageDeadline - now() > 1_000) {
        try {
          const mwRes = deps.mediaWikiFastLane
            ? await abortRace(
                deps.mediaWikiFastLane(requestUrl.href, controller.signal),
                controller,
              )
            : await abortRace(
                fetchMediaWikiFastLane(requestUrl.href, {
                  signal: controller.signal,
                  timeoutMs: Math.max(1_000, Math.min(10_000, stageDeadline - now())),
                  guard: (u) => guard(u, allowlist),
                }),
                controller,
              );
          if (mwRes && mwRes.content.trim()) {
            originStatus = 200;
            sourceUrl = mwRes.finalUrl || requestUrl.href;
            originGuardedHops = [requestUrl.href, sourceUrl];
            if (mwRes.format === 'html') {
              contentType = 'text/html; charset=utf-8';
              kind = 'html';
              rawBody = mwRes.content;
              const extracted = await extractContentWithDefuddle(mwRes.content, sourceUrl, {
                enableTrafilatura: deps.httpGet === undefined,
                signal: controller.signal,
              });
              content = extracted.markdown;
            } else {
              contentType = 'text/plain; charset=utf-8';
              kind = 'text';
              rawBody = mwRes.content;
              content = `# ${mwRes.displayTitle}\n\n${mwRes.content}`;
            }
            if (collapseSpace(content).length >= PAGE_CACHE_MIN_CHARS) {
              l0Handled = true;
            }
          }
        } catch (err) {
          if (callerAborted() || watchdogFired) throw err;
          // L0 fast lane is best-effort — seamlessly fall through to L1 HTTP GET.
        }
      }

      if (!l0Handled) {
        let res: PageHttpResponse;
        try {
          res = await abortRace(
            httpGet(requestUrl.href, {
              signal: controller.signal,
              timeoutMs: Math.max(1, Math.min(PAGE_REQUEST_TIMEOUT_MS, stageDeadline - now())),
              allowlist,
            }),
            controller,
          );
        } catch (err) {
          mapTerminal(err); // throws for blocked/abort/oversize/tls/http-status/transport refusals
          if (
            err instanceof ResearchNetworkError &&
            classifyNetworkFailure(err) === 'transient' &&
            stageDeadline - now() > 0
          ) {
            // ONE same-session compatibility retry for KNOWN TRANSIENT
            // connection/body interruptions only — same stage budget, no route
            // change, never started after the stage expired.
            compatibilityRetry = true;
            res = await abortRace(
              httpGet(requestUrl.href, {
                signal: controller.signal,
                timeoutMs: Math.max(1, Math.min(PAGE_REQUEST_TIMEOUT_MS, stageDeadline - now())),
                allowlist,
              }),
              controller,
            );
            via = 'origin-retry';
          } else {
            throw err;
          }
        }

        originStatus = res.status;
        contentType = res.contentType;
        kind = classifyPageBytes(contentType);
        // Every locally guarded hop of the origin chain (request URL, redirect
        // legs, final) — cookies at ANY hop make the body session-bound.
        originGuardedHops = res.guardedHops ?? [requestUrl.href, res.finalUrl];
        originHeadersSessionBound =
          res.setCookie.length > 0 ||
          /(?:^|[, ])\s*(?:no-store|private)\b/i.test(res.cacheControl) ||
          !varyAllowsCaching(res.vary);

        // L1 curl_cffi browser TLS fingerprint fallback on 403/503/WAF blocks when built-in engine is ready
        if (
          !res.ok &&
          (res.status === 403 || res.status === 503 || res.status === 429) &&
          (deps.managedFetchFallback !== undefined || deps.httpGet === undefined) &&
          stageDeadline - now() > 1_000
        ) {
          const canManaged =
            deps.managedFetchFallback !== undefined || (await isManagedEngineReady());
          if (canManaged) {
            const mfTimeout = Math.max(
              1_000,
              Math.min(PAGE_REQUEST_TIMEOUT_MS, stageDeadline - now()),
            );
            const mf = deps.managedFetchFallback
              ? await abortRace(deps.managedFetchFallback(requestUrl.href, mfTimeout), controller)
              : await abortRace(
                  managedFetch({
                    url: requestUrl.href,
                    timeoutMs: mfTimeout,
                    maxBytes: PAGE_MAX_RAW_BYTES,
                  }),
                  controller,
                );
            if (mf?.ok && typeof mf.html === 'string' && mf.html.trim() && !mf.challengeDetected) {
              const mfBytes = Buffer.from(mf.html, 'utf8');
              res = {
                status: mf.status ?? 200,
                ok: true,
                finalUrl: mf.finalUrl || requestUrl.href,
                contentType: mf.contentType || 'text/html; charset=utf-8',
                bytes: new Uint8Array(mfBytes),
                setCookie: [],
                cacheControl: '',
                vary: null,
                guardedHops: [requestUrl.href, mf.finalUrl || requestUrl.href],
              };
              originStatus = res.status;
              contentType = res.contentType;
              kind = classifyPageBytes(contentType);
              originGuardedHops = res.guardedHops ?? [requestUrl.href, res.finalUrl];
            }
          }
        }

        if (!res.ok) {
          originError = new SearchBoostPageError('http', `抓取失败：HTTP ${res.status}`, false, {
            httpStatus: res.status,
          });
          sourceUrl = res.finalUrl;
        } else if (kind === 'pdf') {
          originError = new SearchBoostPageError(
            'unsupported',
            `该 URL 返回 PDF（${contentType}）——web_fetch 不解析 PDF 二进制。`,
            false,
          );
        } else if (kind === 'image') {
          originError = new SearchBoostPageError(
            'unsupported',
            `该 URL 返回图片（${contentType}）。`,
            false,
          );
        } else if (looksBinaryType(contentType) || binaryBodyReason(res.bytes)) {
          originError = new SearchBoostPageError(
            'unsupported',
            `响应不是文本（content-type=${contentType || 'unknown'}），拒绝作为正文交付。`,
            false,
          );
        } else {
          const decoded = decodeWebBytes(res.bytes, contentType);
          if (undecodableShare(decoded) > 0.2) {
            originError = new SearchBoostPageError(
              'unsupported',
              '页面字节无法解码为文本（charset 不匹配或二进制正文）。',
              false,
            );
          } else {
            sourceUrl = res.finalUrl;
            rawBody = decoded;
            if (kind === 'html') {
              const extracted = await extractContentWithDefuddle(decoded, sourceUrl, {
                enableTrafilatura: deps.httpGet === undefined,
                signal: controller.signal,
              });
              content = extracted.markdown;
            } else if (kind === 'markdown') {
              content = preprocessPage(decoded, sourceUrl, { format: 'markdown' });
            } else {
              content = decoded; // text/json/xml — raw dispatch (Closure patch)
            }
          }
        }
      } // end if (!l0Handled)
    } catch (err) {
      if (callerAborted()) {
        throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true, {
          cause: err,
        });
      }
      if (watchdogFired) {
        throw new SearchBoostPageError(
          'timeout',
          `整体读取预算（${PAGE_OVERALL_MS}ms）已耗尽，已中止。`,
          true,
          { cause: err },
        );
      }
      // Classification runs for BOTH attempts (review finding: a TLS/SSRF/
      // unknown-class failure on the RETRY — or any non-RNE failure — used to
      // escape as non-terminal 'network' and stay reader-eligible).
      mapTerminal(err); // throws for blocked/abort/oversize/tls/http-status/transport refusals
      if (err instanceof SearchBoostPageError && err.terminal) throw err;
      if (err instanceof ResearchNetworkError) {
        if (err.reason === 'timeout')
          originError = new SearchBoostPageError('timeout', err.message, false, { cause: err });
        else originError = new SearchBoostPageError('network', err.message, false, { cause: err });
        // Unknown failure class fails CLOSED: no retry, and the read is
        // ineligible for the relay backup too (never "assumed eligible").
        if (err.reason === 'network' && classifyNetworkFailure(err) === 'unknown') {
          relayIneligible = true;
        }
      } else {
        originError = err;
        // ANY unrecognized failure shape (not RNE, not a typed page error) is
        // exactly the "unknown class" the fail-closed contract covers — the
        // relay stays OFF for it too (review round 2: was relay-eligible).
        if (!(err instanceof SearchBoostPageError)) relayIneligible = true;
      }
    }

    // A useful origin body wins immediately — no reader request. Unknown
    // privacy context (contextToken null) disables the relay too, not just the
    // cache (review finding: "unknown context no cache/relay").
    if (
      collapseSpace(content).length < PAGE_CACHE_MIN_CHARS &&
      jinaEnabled &&
      !relayIneligible &&
      contextToken !== null
    ) {
      if (callerAborted()) {
        throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true);
      }
      const cookiesPresent = await abortRace(hasSessionCookies(requestUrl.href), controller);
      const eligibility = jinaFallbackEligible({
        enabled: jinaEnabled,
        url: requestUrl,
        cookiesPresent,
        originStatus,
        allowlistHosts: allowlist,
      });
      if (eligibility.eligible) {
        const remaining = deadline - now();
        if (remaining <= 0) {
          limitation = { kind: 'reader-skip', message: '整体读取预算已耗尽，未调用备用读取器。' };
        } else {
          try {
            readerEndpoint = jinaReaderEndpointFor(requestUrl);
            const readerRes = await abortRace(
              httpGet(readerEndpoint, {
                // upstream fetch.js reader headers (x-return-format: markdown);
                // anonymous: credentials:'omit' reaches the actual session.fetch.
                headers: { accept: 'text/plain', 'x-return-format': 'markdown' },
                anonymous: true,
                signal: controller.signal,
                timeoutMs: Math.max(1, Math.min(PAGE_REQUEST_TIMEOUT_MS, remaining)),
                allowlist,
              }),
              controller,
            );
            // The reader response's OWN privacy headers gate caching too — a
            // session-bound reader body (rate-limit cookies, `Vary: *`) never
            // enters the shared cache.
            readerHeadersSessionBound =
              readerRes.setCookie.length > 0 ||
              /(?:^|[, ])\s*(?:no-store|private)\b/i.test(readerRes.cacheControl) ||
              !varyAllowsCaching(readerRes.vary);
            if (!readerRes.ok) {
              throw new Error(`reader http ${readerRes.status}`);
            }
            const readerText = Buffer.from(readerRes.bytes).toString('utf8');
            if (
              looksBinaryType(readerRes.contentType) ||
              looksLikePdf(readerRes.bytes, readerRes.contentType) ||
              binaryBodyReason(readerRes.bytes)
            ) {
              throw new Error('reader returned binary content');
            }
            if (undecodableShare(readerText) > 0.2)
              throw new Error('reader returned undecodable text');
            readerReported = readerReportedSourceUrl(readerText);
            // The declared URL may only become a LINK BASE after passing the
            // PUBLIC-URL policy WITH NO ALLOWLIST (a reader-declared private
            // host must never gain configured-endpoint trust); it never
            // replaces the validated URL and never creates cache aliases.
            let readerBase = sourceUrl;
            if (readerReported) {
              try {
                await guard(readerReported, []);
                // A declaration carrying a credential-suspect query must never
                // become a link base either (same policy as origin URLs).
                if (hasCredentialSuspectQuery(new URL(readerReported)))
                  throw new Error('credential-suspect query');
                readerBase = readerReported;
              } catch {
                readerBase = sourceUrl; // untrusted declaration — keep local base
              }
            }
            const reader = preprocessPage(readerText, readerBase, { format: 'markdown' });
            if (collapseSpace(reader).length > collapseSpace(content).length) {
              content = reader;
              via = 'reader';
              kind = 'markdown';
              contentType = readerRes.contentType || 'text/markdown';
              limitation = undefined;
              originError = null;
            }
            if (!collapseSpace(content))
              throw new Error('origin and reader returned no readable content');
          } catch (err) {
            if (callerAborted()) {
              throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true, {
                cause: err,
              });
            }
            if (watchdogFired) {
              // The 40 s whole-call budget expired during the reader call — a
              // late reader outcome is never a success (no return, no cache).
              throw new SearchBoostPageError(
                'timeout',
                `整体读取预算（${PAGE_OVERALL_MS}ms）已耗尽，已中止。`,
                true,
                { cause: err },
              );
            }
            if (originError || !collapseSpace(content)) {
              const failure = originError instanceof SearchBoostPageError ? originError : null;
              const message = `${failure ? failure.message : '抓取失败'}；备用读取器失败：${err instanceof Error ? err.message : String(err)}`;
              throw new SearchBoostPageError(failure?.kind ?? 'network', message, false, {
                cause: err,
              });
            }
            // Keep useful short origin content; the reader being down is a note.
            limitation = {
              kind: 'reader-unavailable',
              message: `备用读取器不可用：${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }
      } else if (collapseSpace(content).length === 0 && originError) {
        // Reader skipped for a policy reason with nothing to show — surface the
        // origin failure plus the skip reason.
        const failure =
          originError instanceof SearchBoostPageError
            ? originError
            : new SearchBoostPageError('network', String(originError), false);
        throw new SearchBoostPageError(
          failure.kind,
          `${failure.message}（备用读取器不适用：${eligibility.reason ?? 'unknown'}）`,
          false,
        );
      }
    } else if (collapseSpace(content).length === 0 && originError) {
      const failure =
        originError instanceof SearchBoostPageError
          ? originError
          : new SearchBoostPageError('network', String(originError), false);
      // Reader skipped for an UNKNOWN session/proxy context: surface the skip
      // reason instead of silently killing an opt-in setting (review round 2).
      const skipReason =
        jinaEnabled && contextToken === null && !relayIneligible
          ? '（备用读取器已禁用：会话/代理上下文未知）'
          : '';
      throw new SearchBoostPageError(failure.kind, `${failure.message}${skipReason}`, false);
    }

    if (collapseSpace(content).length === 0 && !originError) {
      throw new SearchBoostPageError('empty', 'origin 与备用读取器均未返回可读正文。', false);
    }

    // Reader was a candidate but skipped for an UNKNOWN session/proxy context —
    // record the reason instead of silently disabling an opt-in setting.
    if (
      jinaEnabled &&
      contextToken === null &&
      !relayIneligible &&
      !limitation &&
      collapseSpace(content).length < PAGE_CACHE_MIN_CHARS
    ) {
      limitation = {
        kind: 'reader-skip',
        message: '备用读取器已禁用：会话/代理上下文未知（resolveProxy 不可用）。',
      };
    }

    const fetchedAt = new Date(now()).toISOString();
    // Cache the FULL cleaned body when eligible: real text + anonymous PUBLIC
    // context. Fail-closed matrix (root integration repair #2): unknown
    // session/proxy context; cookies at ANY locally guarded hop (request,
    // redirect legs, final — not just the two endpoints); session-bound
    // origin/reader response headers (incl. `Vary: *` / non-safe Vary);
    // private/allowlisted-local hosts at EITHER the request or the final URL;
    // and credential-suspect query URLs are ALL excluded from the shared cache.
    const cleanLen = collapseSpace(content).length;
    const finalKeyUrl = new URL(sourceUrl);
    finalKeyUrl.hash = '';
    const stripBrackets = (h: string): string => h.replace(/^\[|\]$/g, '').toLowerCase();
    const allowlistedHost = (h: string): boolean =>
      allowlist.some((entry) => allowlistEntryHost(entry) === h);
    const requestHost = stripBrackets(requestUrl.hostname);
    const finalHost = stripBrackets(finalKeyUrl.hostname);
    const cacheableHost =
      !isPrivateOrLocalHost(requestHost) &&
      !allowlistedHost(requestHost) &&
      !isPrivateOrLocalHost(finalHost) &&
      !allowlistedHost(finalHost);
    let cookiesForCache = originHeadersSessionBound || readerHeadersSessionBound;
    if (!cookiesForCache) {
      for (const hopUrl of new Set(originGuardedHops)) {
        if (await abortRace(hasSessionCookies(hopUrl), controller)) {
          cookiesForCache = true;
          break;
        }
      }
    }
    if (
      contextToken !== null &&
      !(via === 'reader' && readerContextUnknown) &&
      cacheableHost &&
      !hasCredentialSuspectQuery(requestUrl) &&
      !hasCredentialSuspectQuery(finalKeyUrl) &&
      cleanLen >= PAGE_CACHE_MIN_CHARS &&
      kind !== 'pdf' &&
      kind !== 'image' &&
      kind !== 'other' &&
      !cookiesForCache
    ) {
      // Cancel-before-return: an abort landing during the store-path cookie
      // awaits yields no cache write.
      if (callerAborted()) {
        throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true);
      }
      const record = {
        content,
        ...(rawBody !== undefined ? { rawBody } : {}),
        url: sourceUrl,
        fetchedAt,
        via,
        contentType,
        kind,
        ...(limitation ? { limitation } : {}),
        ...(readerEndpoint ? { readerEndpoint } : {}),
        ...(readerReported !== undefined ? { readerReportedSourceUrl: readerReported } : {}),
        ...(originGuardedHops.length ? { guardedHops: originGuardedHops } : {}),
      };
      const keys = [`${cacheScope}:${finalKeyUrl.href}`];
      if (finalKeyUrl.href !== requestUrl.href) keys.unshift(cacheKey);
      cache.set(keys, record);
    }

    const full = focusFilter(content, args.focus);
    const focused = collapseSpace(full);
    const sourceTotalChars = content.length;
    const focusMiss = Boolean(
      args.focus && focused.length === 0 && collapseSpace(content).length > 0,
    );
    const filteredByFocus = Boolean(args.focus && !focusMiss && full.length < content.length);
    const base = {
      requestedUrl: target,
      finalUrl: sourceUrl,
      via,
      kind,
      contentType,
      content: full,
      sourceTotalChars,
      filteredByFocus,
      focusMiss,
      cacheHit: false,
      compatibilityRetry,
      fetchedAt,
      tookMs: now() - started,
      ...(limitation ? { limitation } : {}),
      ...(readerEndpoint ? { readerEndpoint } : {}),
      ...(readerReported !== undefined ? { readerReportedSourceUrl: readerReported } : {}),
      ...(rawBody !== undefined ? { rawBody } : {}),
    };
    // Cancel-before-return: an abort landing during the store-path awaits ends
    // the read terminal, never a late success.
    if (callerAborted()) {
      throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true);
    }
    return windowPageResult(base, args.offset, args.windowChars ?? base.content.length);
  } catch (err) {
    // Abort-race rejections from the cachedHit/cookie awaits escape as raw
    // ResearchNetworkError('abort') — the public contract is a TYPED
    // SearchBoostPageError on every exit path (review round 2).
    if (err instanceof SearchBoostPageError) throw err;
    if (watchdogFired) {
      throw new SearchBoostPageError(
        'timeout',
        `整体读取预算（${PAGE_OVERALL_MS}ms）已耗尽，已中止。`,
        true,
        { cause: err },
      );
    }
    if (callerAborted() || (err instanceof ResearchNetworkError && err.reason === 'abort')) {
      throw new SearchBoostPageError('abort', callerAbortMessage(args.signal), true, {
        cause: err,
      });
    }
    throw err;
  } finally {
    detach();
  }
}

/**
 * Privacy re-validation of a cache hit (root integration repair #2): the
 * guard re-runs on the request URL (allowlist revocation / DNS drift), and
 * the anonymous-cookie check re-runs at BOTH the request URL and the record's
 * locally validated final URL (cookies may have arrived at the redirect
 * target since the store). Any failure -> undefined (bypass the stale entry
 * with a fresh read).
 */
async function cachedHit(
  rec: PageCacheRecord,
  requestedUrl: string,
  requestUrl: URL,
  allowlist: readonly string[],
  guard: (url: string, allowlist: readonly string[]) => Promise<void>,
  hasSessionCookies: (url: string) => Promise<boolean>,
  started: number,
  now: () => number,
  args: ReadSearchBoostPageArgs,
): Promise<SearchBoostPageReadResult | undefined> {
  try {
    await guard(requestUrl.href, allowlist);
    // The record's locally validated FINAL URL is re-guarded too — allowlist
    // revocation or DNS drift on the redirect-target host bypasses the entry.
    const recUrl0 = new URL(rec.url);
    recUrl0.hash = '';
    if (recUrl0.href !== requestUrl.href) await guard(recUrl0.href, allowlist);
  } catch {
    return undefined;
  }
  if (await hasSessionCookies(requestUrl.href)) return undefined;
  const recUrl = new URL(rec.url);
  recUrl.hash = '';
  // Cookies arriving at ANY locally guarded hop of the STORING read (middle
  // redirect legs included — the record persists the hop list) bypass the hit.
  for (const hop of new Set([...(rec.guardedHops ?? []), recUrl.href])) {
    if (hop === requestUrl.href) continue; // already checked above
    if (await hasSessionCookies(hop)) return undefined;
  }
  return windowResultFromRecord(rec, requestedUrl, 'cache', true, false, started, now, args);
}

/**
 * Race an httpGet promise against the run controller's abort (watchdog or
 * caller): a transport that ignores its per-request deadline/signals can
 * never hang the read past the whole-call budget. The rejection is a
 * ResearchNetworkError('abort') so the existing catch classification
 * (callerAborted → abort; watchdogFired → timeout) applies unchanged.
 */
function abortRace<T>(promise: Promise<T>, controller: AbortController): Promise<T> {
  // An AbortSignal never REPLAYS the abort event to listeners attached after
  // abort() — check the current state first, or a race started post-abort
  // degrades to a plain await (unbounded hang risk, review round 2).
  if (controller.signal.aborted) {
    return Promise.reject(new ResearchNetworkError('abort', '运行中止（watchdog/调用方取消）'));
  }
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const onAbort = () =>
        reject(new ResearchNetworkError('abort', '运行中止（watchdog/调用方取消）'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(
        () => controller.signal.removeEventListener('abort', onAbort),
        () => controller.signal.removeEventListener('abort', onAbort),
      );
    }),
  ]);
}

/** Map a terminal transport error to its typed form (rethrows). */
function mapTerminal(err: unknown): void {
  if (err instanceof SsrfBlockedError) {
    throw new SearchBoostPageError('blocked', err.message, true, { cause: err });
  }
  // netFetch wraps a guard refusal (private/redirect-hop target, dns-failed
  // hostname) as ResearchNetworkError('network', {cause: SsrfBlockedError}) —
  // the SSRF verdict must stay TERMINAL through that wrap: no retry, no
  // reader relay, and the real guard message surfaces to the caller.
  const nestedSsrf = errorObjects(err).find(
    (e): e is SsrfBlockedError => e instanceof SsrfBlockedError,
  );
  if (nestedSsrf) {
    throw new SearchBoostPageError('blocked', nestedSsrf.message, true, { cause: err });
  }
  if (err instanceof SearchBoostTransportError) {
    // Pre/late-dispatch resource refusals (budget/deadline) and queue-aborts
    // from the default bounded transport are TERMINAL for page reads — never
    // retried, never re-routed to the reader relay.
    throw new SearchBoostPageError(
      err.failure === 'abort' ? 'abort' : 'network',
      err.message,
      true,
      { cause: err },
    );
  }
  if (err instanceof ResearchNetworkError) {
    if (err.reason === 'abort')
      throw new SearchBoostPageError('abort', err.message, true, { cause: err });
    if (err.reason === 'body-too-large') {
      throw new SearchBoostPageError(
        'oversize',
        `页面过大（超过 ${PAGE_MAX_RAW_BYTES} 字节下载上限），已中止。`,
        true,
        { cause: err },
      );
    }
    // Strict-redirect opaque refusal + malformed redirect verdicts
    // (missing Location / hop budget) are protocol refusals — terminal for
    // page reads, never retried, never routed to the reader relay.
    if (err.reason === 'http-status') {
      throw new SearchBoostPageError('http', err.message, true, { cause: err });
    }
    // TLS/certificate/policy failures are TERMINAL (root integration repair
    // #3): no compatibility retry, no reader relay, certificate policy never
    // weakened and never routed around.
    if (err.reason === 'network' && classifyNetworkFailure(err) === 'tls') {
      throw new SearchBoostPageError(
        'tls',
        `TLS/证书策略失败（终止，不重试不走备用读取）：${err.message}`,
        true,
        { cause: err },
      );
    }
  }
}

function callerAbortMessage(signal: AbortSignal | undefined): string {
  const reason = signal?.reason;
  return reason instanceof Error ? `读取已取消：${reason.message}` : '读取已取消（调用方中止）。';
}

function windowResultFromRecord(
  rec: PageCacheRecord,
  requestedUrl: string,
  via: 'cache',
  cacheHit: boolean,
  _compatibilityRetry: boolean,
  started: number,
  now: () => number,
  args: ReadSearchBoostPageArgs,
): SearchBoostPageReadResult {
  const full = focusFilter(rec.content, args.focus);
  const focused = collapseSpace(full);
  const focusMiss = Boolean(
    args.focus && focused.length === 0 && collapseSpace(rec.content).length > 0,
  );
  const filteredByFocus = Boolean(args.focus && !focusMiss && full.length < rec.content.length);
  const base = {
    requestedUrl,
    finalUrl: rec.url,
    via,
    kind: rec.kind,
    contentType: rec.contentType,
    content: full,
    sourceTotalChars: rec.content.length,
    filteredByFocus,
    focusMiss,
    cacheHit,
    compatibilityRetry: false,
    fetchedAt: rec.fetchedAt,
    tookMs: now() - started,
    ...(rec.limitation ? { limitation: rec.limitation } : {}),
    ...(rec.readerEndpoint ? { readerEndpoint: rec.readerEndpoint } : {}),
    ...(rec.readerReportedSourceUrl !== undefined
      ? { readerReportedSourceUrl: rec.readerReportedSourceUrl }
      : {}),
    ...(rec.rawBody !== undefined ? { rawBody: rec.rawBody } : {}),
  };
  return windowPageResult(base, args.offset, args.windowChars ?? base.content.length);
}

/** Reader origin constant (exported for tests/eligibility assertions). */
export { READER_ENDPOINT_ORIGIN };
