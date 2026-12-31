/**
 * SearchBoost bounded physical transport (10-11 search-boost pools child).
 *
 * Every physical HTTP call of a SearchBoost fusion run goes through
 * {@link searchBoostHttp}: ONE seam that enforces the child design's resource
 * bounds — per-run physical concurrency (semaphore 3), a per-run HTTP-call
 * budget (24, counting redirect hops), a fusion-group deadline (30s, or 45s
 * when legacy preferred engines join), a per-HTTP deadline (15s covering
 * headers AND body — the netFetch timer covers headers only, so this wrapper
 * owns the deadline end-to-end), and the 2 MiB body cap (host cap overrides
 * the vendored upstream's 8 MB readLimited budget).
 *
 * Security invariants (spec/shell/research-network.md):
 *   - every hop (entry + each redirect) passes `assertPublicHttpUrl` — the
 *     guard closure below is what netFetch's manual redirect loop re-invokes;
 *   - a credential-bearing request (Authorization / x-api-key /
 *     x-subscription-token) NEVER follows a redirect across origins — the
 *     guard rejects the hop instead of re-sending the secret;
 *   - the hop counter inside the guard is how redirect legs count against the
 *     HTTP-call budget.
 *
 * Pure orchestration over netFetch/netGuard — no electron import here beyond
 * what those modules pull in; the inner fetch is injectable for zero-network
 * tests.
 */
import { netFetch, readBodyWithCap, ResearchNetworkError } from './netFetch';
import { assertPublicHttpUrl, EngineGate } from '@closure/shell-core/research/netGuard';

// ── Bounds (child design「Final integration choices」) ──

/** Max concurrently in-flight physical HTTP calls per fusion run. */
export const SEARCH_BOOST_MAX_CONCURRENCY = 5;
/** Max physical HTTP calls per fusion run, including handshakes/redirects/variants. */
export const SEARCH_BOOST_HTTP_BUDGET = 36;
/** Fusion-group deadline for a plain free-pool run. */
export const SEARCH_BOOST_GROUP_DEADLINE_MS = 30_000;
/** Outer call budget when legacy preferred engines (searxng/bocha) join the run. */
export const SEARCH_BOOST_PREFERRED_GROUP_DEADLINE_MS = 45_000;
/** Per-HTTP deadline, covering headers AND the entire body read. */
export const SEARCH_BOOST_HTTP_DEADLINE_MS = 15_000;
/** Host body cap — stricter than the vendored upstream's 8 MB. */
export const SEARCH_BOOST_BODY_MAX_BYTES = 2 * 1024 * 1024;

/** Why a physical call was refused before dispatch (distinct from engine failures). */
export type SearchBoostTransportFailure = 'budget' | 'deadline' | 'abort';

/** Typed pre/late-dispatch refusal — runners surface these as unattempted/cancelled, not engine errors. */
export class SearchBoostTransportError extends Error {
  constructor(
    public readonly failure: SearchBoostTransportFailure,
    message: string,
  ) {
    super(message);
    this.name = 'SearchBoostTransportError';
  }
}

// ── Semaphore ──

/** Counting semaphore with FIFO waiters (deterministic under test). */
export class Semaphore {
  private available: number;
  private readonly waiters: (() => void)[] = [];

  constructor(readonly limit: number) {
    this.available = limit;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    // The releasing side decremented `available` on our behalf.
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next(); // permit transfers directly — `available` stays decremented
      return;
    }
    this.available += 1;
  }
}

// ── Run bounds context ──

export interface SearchBoostRunBounds {
  /** Physical-call concurrency gate. */
  semaphore: Semaphore;
  /** Remaining physical HTTP calls (entry + redirect hops) this run may make. */
  httpBudget: number;
  /** Fusion-group wall deadline (epoch ms). */
  groupDeadlineMs: number;
  /** Caller cancellation for the run (NOT any single waiter's signal — the flight layer owns isolation). */
  signal?: AbortSignal;
  /** Per-host anti-ban spacing (same gate semantics as the sequential chain). */
  gate: EngineGate;
  /** Origin-level SSRF allowlist (configured SearXNG endpoints may be local). */
  allowlist: readonly string[];
  /** Engines that actually got at least one physical dispatch (unattempted tracking). */
  dispatchedEngines: Set<string>;
}

export function createSearchBoostRunBounds(opts: {
  preferred?: boolean;
  signal?: AbortSignal;
  gate?: EngineGate;
  allowlist?: readonly string[];
  httpBudget?: number;
  /** DURATION in ms from now (NOT an epoch) — becomes the bounds' absolute groupDeadlineMs. */
  groupDeadlineMs?: number;
  now?: () => number;
}): SearchBoostRunBounds {
  return {
    semaphore: new Semaphore(SEARCH_BOOST_MAX_CONCURRENCY),
    httpBudget: opts.httpBudget ?? SEARCH_BOOST_HTTP_BUDGET,
    groupDeadlineMs:
      (opts.now ?? Date.now)() +
      (opts.groupDeadlineMs ??
        (opts.preferred
          ? SEARCH_BOOST_PREFERRED_GROUP_DEADLINE_MS
          : SEARCH_BOOST_GROUP_DEADLINE_MS)),
    signal: opts.signal,
    gate: opts.gate ?? new EngineGate(),
    allowlist: opts.allowlist ?? [],
    dispatchedEngines: new Set(),
  };
}

// ── Response view ──

/**
 * Minimal response view the SearchBoost providers need: richer than the
 * sequential chain's `EngineFetchResult` because exa-free reads the
 * `mcp-session-id` response header before the body, and JSON providers want
 * repeatable text/json access on a byte-capped buffer.
 */
export interface SearchBoostResponse {
  status: number;
  ok: boolean;
  /** Best-effort final URL (last guarded hop — netFetch Response.url is unreliable). */
  finalUrl: string;
  /** Case-insensitive single header lookup. */
  header(name: string): string | null;
  /** All `set-cookie` values (baidu bootstrap); empty when none. */
  setCookie(): string[];
  /** UTF-8 body under the byte cap; repeatable (already buffered + deadline-guarded). */
  text(): Promise<string>;
  /**
   * Raw buffered bytes (page reads: binary/PDF/charset detection). OPTIONAL so
   * existing engine fixtures that only construct text() views stay valid; the
   * production transport always provides it.
   */
  bytes?(): Uint8Array;
  /** Every locally guarded hop URL (entry, redirect legs, final) — page privacy checks cover all of them. */
  guardedHops?(): string[];
}

// ── Physical call ──

export interface SearchBoostHttpInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /**
   * Request credentials mode forwarded to the session fetch on EVERY hop
   * (e.g. 'omit' for anonymous reader requests — the research session's own
   * cookies must never ride a third-party relay call).
   */
  credentials?: RequestCredentials;
  /**
   * Explicit call-boundary contract: this request's BODY embeds a credential
   * (e.g. tavily's JSON `api_key`). Credential-bearing requests never follow
   * cross-origin redirects — 307/308 preserve the method AND body, so a
   * public redirect would silently re-send the key to the second origin.
   * 301/302/303 (body-dropping) are refused too: fail-closed for
   * credentialed calls is deliberate over-restriction, not an oversight.
   * The transport applies the same cross-origin refusal as for credential
   * HEADERS; providers must not rely on header inspection.
   */
  carriesSecretBody?: boolean;
}

export interface SearchBoostHttpOpts {
  timeoutMs?: number;
  /** Narrow endpoint policy for X/auth calls; checked at EVERY hop, before public DNS. */
  allowedOrigins?: readonly string[];
  /** Engine id for unattempted tracking (omitted for probes). */
  engineId?: string;
  /** Per-call body cap override (never above the host cap). */
  maxBytes?: number;
  /**
   * Strict redirect mode (page reads): opaque/status-0 manual answers are
   * refused instead of automatically followed (unvalidated hops never run
   * under page reads). Default false keeps the search-engine semantics.
   */
  strictRedirect?: boolean;
  /** Auth callers need only error headers; cancel private bodies without buffering. Default retains ordinary engine behavior. */
  discardErrorBody?: boolean;
}

/** Injectable inner transport (tests pass fixture fetches; zero network). */
export type SearchBoostInnerFetch = typeof netFetch;

const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-subscription-token',
  'mcp-session-id',
]);
// mcp-session-id: not an API key, but it authorizes continuation of an
// (anonymous) exa-free MCP session within its rate limit — re-sending it to a
// redirect target origin would hand that session's quota to a third party.

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * One bounded physical HTTP call. Throws {@link SearchBoostTransportError}
 * for pre/late-dispatch refusals (budget/deadline/abort) and
 * `ResearchNetworkError` for transport/body failures — see module doc for the
 * bound matrix.
 */
export async function searchBoostHttp(
  bounds: SearchBoostRunBounds,
  url: string,
  init: SearchBoostHttpInit = {},
  opts: SearchBoostHttpOpts = {},
  innerFetch: SearchBoostInnerFetch = netFetch,
): Promise<SearchBoostResponse> {
  if (bounds.signal?.aborted) {
    throw new SearchBoostTransportError('abort', `请求在发出前已被取消：${url}`);
  }
  const now = Date.now();
  if (now >= bounds.groupDeadlineMs) {
    throw new SearchBoostTransportError('deadline', `融合组预算已耗尽，放弃请求：${url}`);
  }
  if (bounds.httpBudget <= 0) {
    throw new SearchBoostTransportError(
      'budget',
      `本轮物理请求预算（${SEARCH_BOOST_HTTP_BUDGET} 次）已耗尽：${url}`,
    );
  }
  // Decrement synchronously with the check — the awaits below would otherwise
  // let a concurrent caller slip past the same last budget unit.
  bounds.httpBudget -= 1;
  if (opts.engineId) bounds.dispatchedEngines.add(opts.engineId);

  // Credential-bearing requests must never cross origins on redirect — the
  // guard below re-runs on every hop and compares against this entry origin.
  const headerEntries = Object.entries(init.headers ?? {});
  // Credential-bearing = secret in a HEADER or an explicitly marked secret
  // BODY (tavily's api_key) — both get the same cross-origin redirect refusal.
  // Header inspection alone is NOT sufficient: 307/308 preserve bodies.
  const carriesCredentials =
    headerEntries.some(([k]) => CREDENTIAL_HEADERS.has(k.toLowerCase())) ||
    init.carriesSecretBody === true;
  const entryOrigin = originOf(url);
  let lastGuardedUrl = url;
  const guardedHops: string[] = [];
  let hops = 0;

  const guard = async (hopUrl: string): Promise<void> => {
    if (opts.allowedOrigins && !opts.allowedOrigins.includes(originOf(hopUrl))) {
      throw new SearchBoostTransportError('abort', '请求目标不在该路线允许的 HTTPS 来源中。');
    }
    if (hops > 0) {
      // A redirect leg is another physical HTTP call — count it against the
      // budget and refuse the hop (not just the next entry) when exhausted.
      if (bounds.httpBudget <= 0) {
        throw new SearchBoostTransportError(
          'budget',
          `重定向跳转超出物理请求预算，已拦截：${hopUrl}`,
        );
      }
      bounds.httpBudget -= 1;
      if (carriesCredentials && originOf(hopUrl) !== entryOrigin) {
        throw new SearchBoostTransportError(
          'abort',
          `携带凭据的请求拒绝跨源重定向（${entryOrigin} → ${originOf(hopUrl)}）：${hopUrl}`,
        );
      }
    }
    hops += 1;
    lastGuardedUrl = hopUrl;
    guardedHops.push(hopUrl);
    await assertPublicHttpUrl(hopUrl, bounds.allowlist);
  };

  // Host spacing happens OUTSIDE the semaphore — waiting on the gate must not
  // consume one of the 3 concurrency slots.
  await waitWithinBounds(bounds.gate.acquire(hostOfUrl(url)), bounds);
  await waitWithinBounds(bounds.semaphore.acquire(), bounds, () => bounds.semaphore.release());
  // The waits above can straddle a run abort or the group deadline — a call
  // that queued past them must not still fire (AC3 queue cancellation; also
  // keeps dead-on-arrival calls from eating budget other engines needed).
  if (bounds.signal?.aborted) {
    bounds.semaphore.release();
    throw new SearchBoostTransportError('abort', `排队期间运行已取消，放弃请求：${url}`);
  }
  if (Date.now() >= bounds.groupDeadlineMs) {
    bounds.semaphore.release();
    throw new SearchBoostTransportError('deadline', `排队超出融合组预算，放弃请求：${url}`);
  }

  // One deadline governs headers AND body: our controller aborts the fetch
  // signal (which also errors the body stream) at min(15s, remaining group).
  // The run-level signal links in mid-flight too — a cancelled fusion run
  // kills in-flight physical requests, not just future ones.
  const perHttpMs = Math.min(
    opts.timeoutMs ?? SEARCH_BOOST_HTTP_DEADLINE_MS,
    SEARCH_BOOST_HTTP_DEADLINE_MS,
    bounds.groupDeadlineMs - Date.now(),
  );
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(perHttpMs, 1),
  );
  const onRunAbort = () => controller.abort();
  if (bounds.signal) bounds.signal.addEventListener('abort', onRunAbort, { once: true });

  // Function declaration (not a const arrow) so TS control-flow treats calls
  // to it as never-returning — definite assignment after catch blocks holds.
  function classify(err: unknown): never {
    if (err instanceof SearchBoostTransportError) throw err;
    if (timedOut) {
      throw new ResearchNetworkError(
        'timeout',
        `请求超时（${SEARCH_BOOST_HTTP_DEADLINE_MS}ms 含响应体）：${url}`,
      );
    }
    if (bounds.signal?.aborted) {
      throw new SearchBoostTransportError('abort', `请求已取消：${url}`);
    }
    if (err instanceof ResearchNetworkError) throw err;
    throw new ResearchNetworkError(
      'network',
      `网络请求失败：${url}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }

  try {
    const response = await Promise.race([
      innerFetch(
        url,
        {
          method: init.method,
          headers: init.headers,
          body: init.body,
          signal: controller.signal,
          ...(init.credentials ? { credentials: init.credentials } : {}),
        },
        { timeoutMs: 0, guard, ...(opts.strictRedirect ? { strictRedirect: true } : {}) },
      ).then((res) => {
        if (controller.signal.aborted) void res.body?.cancel().catch(() => undefined);
        return res;
      }),
      abortRejection(controller),
    ]).catch(classify);
    const headers = response.headers as unknown as { getSetCookie?: () => string[] };
    const finalUrl = lastGuardedUrl;

    // The body is read EAGERLY, inside the same per-HTTP deadline — a lazy
    // `text()` would outlive this call's finally{} (timer cleanup) and lose
    // its deadline (the baseline netFetch gap this seam exists to close).
    // Every current consumer reads the body, so buffering once is also the
    // repeatable-access story.
    let buffered: Buffer;
    try {
      if (opts.discardErrorBody && !response.ok) {
        void response.body?.cancel().catch(() => undefined);
        buffered = Buffer.alloc(0);
      } else {
        // readBodyWithCap owns a locked reader. Calling response.body.cancel()
        // after racing it cannot cancel that reader. Bind the upstream pump to
        // our controller so timeout/abort releases even a stalled source stream.
        const boundedResponse = response.body
          ? new Response(
              response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
                signal: controller.signal,
              }),
              { headers: response.headers },
            )
          : response;
        buffered = await Promise.race([
          readBodyWithCap(
            boundedResponse,
            Math.min(opts.maxBytes ?? SEARCH_BOOST_BODY_MAX_BYTES, SEARCH_BOOST_BODY_MAX_BYTES),
            url,
          ),
          abortRejection(controller),
        ]);
      }
    } catch (err) {
      controller.abort(); // also cancels the upstream pump while its reader is locked
      // The losing read may still hold the stream open — release it like the
      // upstream engines layer does (res.body?.cancel()) so a raced-away
      // timeout/abort does not leak the connection until GC.
      try {
        await response.body?.cancel();
      } catch {
        /* release errors are best-effort */
      }
      clearTimeout(timer);
      classify(err);
    }

    return {
      status: response.status,
      ok: response.ok,
      finalUrl,
      header: (name) => response.headers.get(name),
      setCookie: () =>
        headers && typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [],
      text: async () => buffered.toString('utf-8'),
      bytes: () => new Uint8Array(buffered),
      guardedHops: () => [...guardedHops],
    };
  } finally {
    clearTimeout(timer);
    if (bounds.signal) bounds.signal.removeEventListener('abort', onRunAbort);
    bounds.semaphore.release();
  }
}

function abortRejection(controller: AbortController): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(new DOMException('The operation was aborted', 'AbortError')),
      { once: true },
    );
  });
}

/** Queue waits belong to the whole operation, including a stalled host gate. */
async function waitWithinBounds(
  wait: Promise<void>,
  bounds: SearchBoostRunBounds,
  releaseLate?: () => void,
): Promise<void> {
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout>;
  let onAbort: () => void = () => undefined;
  const acquired = wait.then(() => {
    if (abandoned) releaseLate?.();
  });
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new SearchBoostTransportError('abort', '排队请求已取消。'));
    bounds.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () => reject(new SearchBoostTransportError('deadline', '排队已超出整轮预算期限。')),
      Math.max(0, bounds.groupDeadlineMs - Date.now()),
    );
    if (bounds.signal?.aborted) onAbort();
  });
  try {
    await Promise.race([acquired, stopped]);
  } catch (err) {
    abandoned = true;
    throw err;
  } finally {
    clearTimeout(timer!);
    bounds.signal?.removeEventListener('abort', onAbort);
  }
}
