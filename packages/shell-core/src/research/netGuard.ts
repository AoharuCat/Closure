/**
 * Research network protocol guard + throttling (Story 3.6 WP2, R3 / design D7).
 *
 * Pure Node (no electron import).
 *
 * Outbound protocol policy (2026-11-29 operator-authorized simplification):
 *   - Enforces strict `http:` / `https:` scheme whitelist (blocks `file:`,
 *     `javascript:`, `data:`, `ftp:`, etc.) and valid URL syntax.
 *   - Private IP / loopback / local suffix / OS DNS SSRF blocking was removed
 *     to eliminate proxy / Steam++ / TUN Fake-IP false positives on desktop.
 *
 * Throttling (D9): `LruTtlCache` (same-query search results, TTL 10min, LRU
 * cap 50) + `EngineGate` (min 500ms between calls to the same engine host).
 * Both take an injectable `now` for deterministic tests.
 */

// ── Protocol guard ──

/** Why a URL was blocked. Kept union-compatible for downstream error handling. */
export type SsrfBlockReason = 'invalid-url' | 'scheme' | 'private-ip' | 'dns-failed';

/** Thrown by {@link assertPublicHttpUrl}; handlers catch and degrade friendly (R8). */
export class SsrfBlockedError extends Error {
  readonly url: string;
  readonly blockReason: SsrfBlockReason;

  constructor(url: string, blockReason: SsrfBlockReason, message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
    this.url = url;
    this.blockReason = blockReason;
  }
}

/** Legacy DNS lookup type kept for signature compatibility with downstream callers. */
export type DnsLookupFn = (hostname: string) => Promise<string[]>;

/**
 * Origin string helper (P9, CR 2026-08-15): `host` when the URL carries no
 * explicit port, `host:port` when it does. IPv6 literals get brackets back
 * when a port is present (`[::1]:8888`).
 */
export function urlOrigin(url: URL): string {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!url.port) return host;
  return host.includes(':') ? `[${host}]:${url.port}` : `${host}:${url.port}`;
}

/**
 * Origin-level entry match (P9): an entry equals the request's origin
 * (`host:port` — port-exact) OR the entry is a BARE host that equals the
 * request hostname (any port).
 */
export function allowlistMatchesOrigin(entry: string, url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const e = entry.trim().toLowerCase();
  return e === urlOrigin(url) || e === host;
}

/**
 * Assert a research URL is a valid `http:` or `https:` URL.
 * Resolves when allowed; throws {@link SsrfBlockedError} on invalid syntax or
 * disallowed protocol (`file:`, `javascript:`, `data:`, `ftp:`, etc.).
 * Signature kept backward-compatible with downstream callers.
 */
export async function assertPublicHttpUrl(
  url: string,
  _allowlist: readonly string[] = [],
  _resolveHost?: DnsLookupFn,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SsrfBlockedError(url, 'invalid-url', `URL 格式非法：${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(
      url,
      'scheme',
      `非 http/https 协议已拦截（${parsed.protocol}）：${url}`,
    );
  }
}

// ── Throttle layer (design D9) ──

/** Same-query search-result cache lifetime. */
export const SEARCH_RESULT_TTL_MS = 10 * 60 * 1000;
/** Max cached queries (LRU — least recently used query is evicted first). */
export const SEARCH_RESULT_CACHE_CAPACITY = 50;
/** Min interval between two calls to the SAME engine host (anti-ban hygiene). */
export const ENGINE_MIN_INTERVAL_MS = 500;

/**
 * Tiny LRU + TTL cache (query → hits). `Map` iteration order does the LRU
 * bookkeeping: `get` re-inserts to refresh recency, `set` evicts the oldest
 * entry when over capacity, and expired entries are dropped lazily on access.
 * All time reads go through the injectable `now` — deterministic under test.
 */
export class LruTtlCache<T> {
  private map = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number = SEARCH_RESULT_TTL_MS,
    private readonly capacity: number = SEARCH_RESULT_CACHE_CAPACITY,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get(key: string): T | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh recency.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: this.now() + this.ttlMs });
    if (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }
}

/** Search-result cache with the research defaults (query → hits, TTL 10min, LRU 50). */
export function createSearchResultCache<T>(overrides?: {
  ttlMs?: number;
  capacity?: number;
  now?: () => number;
}): LruTtlCache<T> {
  return new LruTtlCache<T>(overrides?.ttlMs, overrides?.capacity, overrides?.now);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Per-engine-host rate gate (D9): min interval between two calls to the same
 * engine host. `waitMs`/`mark` are pure bookkeeping (tests assert the math via
 * an injected clock); `acquire` is the convenience the WP4 chain executor uses
 * (wait out the remainder, then mark).
 */
export class EngineGate {
  private lastAt = new Map<string, number>();

  constructor(
    private readonly minIntervalMs: number = ENGINE_MIN_INTERVAL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** ms this engine host must still wait (0 = may call now). Pure — no timers. */
  waitMs(engineHost: string): number {
    const last = this.lastAt.get(engineHost);
    if (last === undefined) return 0;
    const remaining = this.minIntervalMs - (this.now() - last);
    return remaining > 0 ? remaining : 0;
  }

  /** Record that a call to this engine host just fired. */
  mark(engineHost: string): void {
    this.lastAt.set(engineHost, this.now());
  }

  /**
   * Wait out the remaining interval (if any), then mark. P8 (CR 2026-08-15):
   * the wait is a RE-CHECK LOOP, not a single sleep — two waiters waking from
   * the same instant both re-derive `waitMs` (the first to mark pushes the
   * other back out), so concurrent acquirers stay mutually spaced instead of
   * firing together.
   */
  async acquire(engineHost: string): Promise<void> {
    for (;;) {
      const wait = this.waitMs(engineHost);
      if (wait <= 0) break;
      await sleep(wait);
    }
    this.mark(engineHost);
  }
}
