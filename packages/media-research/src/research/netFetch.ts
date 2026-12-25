/**
 * Research network fetch seam (Story 3.6 WP2, R13 / design D6; CR 2026-08-15
 * P1/P2/P3).
 *
 * ALL research outbound (search engines, wiki endpoints, web_fetch, doc-parser
 * health probes) goes through this wrapper over the DEDICATED research
 * partition session (researchSession.ts, P2). Ordinary consumers use Session.fetch;
 * singleHop uses its underlying net.request primitive with that same Session,
 * because Electron's fetch manual mode cannot return redirect responses. The Chromium
 * networking stack automatically honors the system proxy (incl. WPAD/PAC;
 * JupyterLab Desktop precedent, web-search-design-survey), and the research
 * proxy tier (applyResearchProxy, configIpc) steers ONLY that session. This
 * module stays dumb transport and never reads config.
 *
 * Agent code NEVER reaches this file — research handlers live in the shell
 * (agent 纯编排零网络, spec/agent/agent-tools.md injection boundary).
 *
 * Error contract:
 *   - Non-2xx responses are RETURNED, not thrown — the caller decides per
 *     engine/endpoint whether a status is fatal (`expectOk` opts in).
 *   - Transport-layer failures (timeout / abort / network) throw a typed
 *     `ResearchNetworkError` for the engine chain executor (WP4) to catch and
 *     degrade gracefully (R8).
 *
 * SSRF redirect policy (P1): a caller that passes `opts.guard` gets MANUAL
 * redirect following (max {@link NET_FETCH_MAX_REDIRECTS} hops) — every
 * Location is re-guarded BEFORE the next hop, so a public URL can never
 * bounce through a 30x into a private target. Callers WITHOUT a guard keep
 * the transport's automatic following (the sanctioned localhost probes and
 * already-guarded engine endpoints). The documented net.fetch limitation
 * "the .url of the returned Response is incorrect" makes the manual loop the
 * ONLY reliable way to know where redirects landed — we track every hop URL
 * ourselves.
 *
 * Body budget (P3): netFetch never reads the body itself (the Response is
 * passed through); callers MUST read via `readBodyWithCap`/`readTextWithCap`
 * so a lying/oversized body cannot balloon the main process. Content-Length
 * is pre-checked and the stream is cut the moment the cap is crossed.
 *
 * Default UA is identifying (`Closure/1.0 (writing-research)`, D9 anti-bot
 * hygiene: search engines see an honest crawler-style agent, not a spoofed
 * browser). An explicit `user-agent` in `init.headers` or `opts.ua` wins.
 */
import { randomUUID } from 'node:crypto';
import { Readable, type Writable } from 'node:stream';
import {
  getHostElectronNetApis,
  getResearchSessionViaPort,
} from '@closure/shell-core/core/hostNetPort';

interface ResearchSessionWithFetch {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  webRequest?: {
    onBeforeSendHeaders(
      listener: (
        details: { id: number; requestHeaders: Record<string, string> },
        callback: (response: { requestHeaders?: Record<string, string> }) => void,
      ) => void,
    ): void;
    onHeadersReceived(
      listener: (
        details: { id: number; responseHeaders?: Record<string, string[]> },
        callback: (response: Record<string, never>) => void,
      ) => void,
    ): void;
  };
}

interface ResearchIncomingMessageLike extends Readable {
  statusCode: number;
  statusMessage?: string;
  rawHeaders: string[];
  headers: Record<string, string | string[]>;
}

interface ResearchClientRequestLike {
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'response', listener: (response: ResearchIncomingMessageLike) => void): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  write(chunk: Uint8Array | Buffer): void;
  end(): void;
  abort(): void;
}

function getResearchSession(): ResearchSessionWithFetch | null {
  return (getResearchSessionViaPort() as ResearchSessionWithFetch | null) ?? null;
}

/** Identifying friendly UA for API / MediaWiki endpoints. */
export const RESEARCH_UA = 'Closure/1.0 (writing-research)';

/**
 * Realistic Chromium desktop User-Agent matching the current Electron
 * Chromium version (falls back to 136.0.0.0 in plain Node/tests).
 */
export function buildChromeBrowserUa(): string {
  const chromeVer = (typeof process !== 'undefined' && process.versions?.chrome) || '136.0.0.0';
  const platformToken =
    typeof process !== 'undefined' && process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : typeof process !== 'undefined' && process.platform === 'linux'
        ? 'X11; Linux x86_64'
        : 'Windows NT 10.0; Win64; x64';
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
}

export const CHROME_BROWSER_UA = buildChromeBrowserUa();

/** Heuristic: API/MediaWiki endpoints prefer an honest identifying UA; ordinary web pages get realistic Chrome headers. */
export function isApiLikeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host.startsWith('api.') || host.startsWith('mcp.') || host.startsWith('graphql.'))
      return true;
    if (
      pathname.endsWith('/api.php') ||
      pathname.includes('/rest.php') ||
      pathname.includes('/api/') ||
      pathname.startsWith('/v1/') ||
      pathname.startsWith('/v2/') ||
      pathname.includes('/graphql')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Realistic Chromium navigation headers for ordinary web page fetches. */
export function buildBrowserNavigationHeaders(
  opts: { acceptLanguage?: string; referer?: string } = {},
): Record<string, string> {
  return {
    'user-agent': CHROME_BROWSER_UA,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'accept-language': opts.acceptLanguage ?? 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': opts.referer ? 'same-origin' : 'none',
    'sec-fetch-user': '?1',
    'upgrade-insecure-requests': '1',
    ...(opts.referer ? { referer: opts.referer } : {}),
  };
}

/** Default request budget (design D9: chain per-engine timeout 10s). */
export const DEFAULT_RESEARCH_TIMEOUT_MS = 10_000;

/** Max manual redirect hops before the chain is declared a loop (P1). */
export const NET_FETCH_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * Classification carried on {@link ResearchNetworkError}. `body-too-large` is
 * the P3 streaming-cap verdict.
 */
export type ResearchNetworkErrorReason =
  'timeout' | 'abort' | 'http-status' | 'network' | 'body-too-large';

/**
 * Typed transport error. `reason` discriminates the failure class for the chain
 * executor; the underlying error (if any) rides the standard `cause` chain.
 */
export class ResearchNetworkError extends Error {
  readonly reason: ResearchNetworkErrorReason;

  constructor(reason: ResearchNetworkErrorReason, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ResearchNetworkError';
    this.reason = reason;
  }
}

export interface NetFetchOptions {
  /** Abort the request after this many ms. `0` disables the timeout. Default 10s. */
  timeoutMs?: number;
  /** User-Agent override. Default: Chrome UA for ordinary web pages, {@link RESEARCH_UA} for API endpoints. */
  ua?: string;
  /** Header profile override: `'browser'` forces Chrome navigation headers; `'api'` forces {@link RESEARCH_UA}. */
  profile?: 'browser' | 'api';
  /** External abort signal (tool run aborts, chain cancellation). */
  signal?: AbortSignal;
  /**
   * SSRF guard re-run on EVERY hop, redirects included (P1). When present,
   * redirects are followed MANUALLY (max {@link NET_FETCH_MAX_REDIRECTS}) —
   * each Location header is guarded before the next fetch. If the transport
   * answers a manual request with an opaque response (manual mode degraded),
   * a single automatic follow takes over from the current URL — the callers'
   * entry + final-URL guards remain the belt.
   */
  guard?: (url: string) => Promise<void>;
  /**
   * STRICT redirect mode: an opaque/status-0 answer to a manual redirect
   * request is REFUSED instead of silently falling back to unguarded
   * `redirect: 'follow'` — an unvalidated hop chain must never bypass a
   * caller-supplied SSRF `guard`. Defaults to `true` whenever `guard` is set.
   */
  strictRedirect?: boolean;
  /** Browser bridge: return exactly ONE guarded HTTP hop, including its Set-Cookie/Location.
   * The isolated browser follows redirects and supplies its own cookies; no opaque fallback. */
  singleHop?: boolean;
}

/**
 * Fetch a research URL via the research partition session with a default
 * timeout, identifying UA, and typed errors. See module doc for the
 * non-2xx + redirect policies.
 */
export async function netFetch(
  url: string,
  init: RequestInit = {},
  opts: NetFetchOptions = {},
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RESEARCH_TIMEOUT_MS;
  const external = opts.signal ?? init.signal;

  if (external?.aborted) {
    // Pre-aborted signal: fail fast without touching the network.
    throw new ResearchNetworkError('abort', `请求在发出前已被取消：${url}`);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
  const onExternalAbort = () => controller.abort();
  if (external) external.addEventListener('abort', onExternalAbort, { once: true });

  // Ordinary web pages receive realistic Chromium headers matching Electron's
  // TLS fingerprint; API endpoints keep the friendly identifying RESEARCH_UA.
  // Explicit caller headers or opts.ua always win.
  const headers = new Headers(init.headers);
  const useApiProfile = opts.profile === 'api' || (opts.profile !== 'browser' && isApiLikeUrl(url));
  if (opts.ua) {
    if (!headers.has('user-agent')) headers.set('user-agent', opts.ua);
  } else if (useApiProfile) {
    if (!headers.has('user-agent')) headers.set('user-agent', RESEARCH_UA);
  } else {
    const browserHeaders = buildBrowserNavigationHeaders();
    for (const [k, v] of Object.entries(browserHeaders)) {
      if (!headers.has(k)) headers.set(k, v);
    }
  }

  try {
    const flow = opts.singleHop
      ? fetchSingleHop(url, init, headers, controller, opts.guard)
      : opts.guard
        ? followWithGuard(url, init, headers, controller, opts.guard, opts.strictRedirect !== false)
        : fetchOnce(url, init.method ?? 'GET', headers, init.body, controller, 'follow');
    // Race the transport against its own abort signal so timeout/abort
    // classification holds even if the transport is slow to settle — the
    // abort rejection always wins the race the moment the timer/signal fires.
    // Losing-promise rejections are absorbed by `race` (no unhandled runs).
    return await Promise.race([flow, abortRejection(controller)]);
  } catch (err) {
    // Typed verdicts thrown INSIDE the guarded loop (redirect budget, missing
    // Location, hop-guard rejections) are final — they must survive as their
    // own classification, not be re-wrapped as generic network errors.
    if (err instanceof ResearchNetworkError) throw err;
    if (timedOut) {
      throw new ResearchNetworkError('timeout', `请求超时（${timeoutMs}ms）：${url}`, {
        cause: err,
      });
    }
    if (external?.aborted) {
      throw new ResearchNetworkError('abort', `请求已取消：${url}`, { cause: err });
    }
    throw new ResearchNetworkError('network', `网络请求失败：${url}（${errMsg(err)}）`, {
      cause: err,
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}

async function fetchSingleHop(
  url: string,
  init: RequestInit,
  headers: Headers,
  controller: AbortController,
  guard: NetFetchOptions['guard'],
): Promise<Response> {
  if (!guard) throw new ResearchNetworkError('network', 'singleHop requires an explicit URL guard');
  await guard(url);
  if (controller.signal.aborted)
    throw new ResearchNetworkError('abort', 'singleHop aborted during URL guard');
  // Electron 44 Session.fetch rejects manual 302s; use net.request to capture hop-1 headers safely.
  const normalized = new Request(url, {
    ...init,
    headers,
    signal: controller.signal,
    redirect: 'manual',
    duplex: 'half',
  } as RequestInit);
  const origin = normalized.headers.get('origin') ?? undefined;
  const credentials =
    normalized.credentials === 'same-origin' && !origin ? 'include' : normalized.credentials;
  const research = getResearchSession();
  const netRequest = getHostElectronNetApis()?.net?.request;
  if (!research || !netRequest) {
    throw new ResearchNetworkError(
      'network',
      'singleHop requires registered host research session and net.request',
    );
  }
  const capture = captureSingleHopHeaders(research);
  const token = randomUUID();
  const pending: HopHeaders = {};
  capture.pending.set(token, pending);
  normalized.headers.set(HOP_TOKEN_HEADER, token);
  return new Promise<Response>((resolve, reject) => {
    let request: ResearchClientRequestLike;
    const releaseHeaders = () => {
      capture.pending.delete(token);
      if (pending.requestId !== undefined) capture.requests.delete(pending.requestId);
    };
    try {
      request = netRequest({
        url: normalized.url,
        method: normalized.method,
        session: research,
        redirect: 'manual',
        credentials,
        origin,
        headers: Object.fromEntries(
          [...normalized.headers.entries()].filter(([k]) => !/^sec-fetch-/i.test(k)),
        ),
      } as Parameters<typeof netRequest>[0]) as unknown as ResearchClientRequestLike;
    } catch (error) {
      releaseHeaders();
      reject(error);
      return;
    }
    let message: ResearchIncomingMessageLike | undefined;
    let returned = false;
    const cleanup = () => {
      releaseHeaders();
      controller.signal.removeEventListener('abort', abort);
    };
    const fail = (error: Error) => {
      cleanup();
      if (!returned) {
        returned = true;
        reject(error);
      } else if (message && !message.destroyed) message.destroy(error);
      request.abort();
    };
    const abort = () =>
      fail(new ResearchNetworkError('abort', `Single-hop request cancelled: ${url}`));
    request.on('error', (error) => {
      cleanup();
      if (!returned) {
        returned = true;
        reject(error);
      } else if (message && !message.destroyed) message.destroy(error);
    });
    request.on('redirect', (status, _method, _target, _raw) => {
      if (controller.signal.aborted) {
        abort();
        return;
      }
      try {
        const responseHeaders = new Headers();
        // credentials:omit strips Set-Cookie from Electron's redirect event.
        // The matching native request's earlier raw-header event retains them.
        if (!pending.headers) throw new Error('singleHop redirect raw headers unavailable');
        for (const [name, values] of Object.entries(pending.headers)) {
          for (const value of Array.isArray(values) ? values : [values])
            responseHeaders.append(name, value);
        }
        const response = new Response(null, { status, headers: responseHeaders });
        returned = true;
        cleanup();
        resolve(response);
        // No followRedirect call. Redirect bodies are unavailable at this event;
        // the browser receives status/Location/Set-Cookie and owns its next hop.
        request.abort();
      } catch (error) {
        fail(error as Error);
      }
    });
    request.on('response', (rawMessage) => {
      // Electron's declarations expose the events but omit the Node stream base.
      const incoming = rawMessage as ResearchIncomingMessageLike;
      message = incoming;
      incoming.once('error', cleanup);
      incoming.once('end', cleanup);
      incoming.once('close', () => {
        cleanup();
        // Response.body.cancel()/body-cap destroys the readable. Cancel the
        // native loader too, rather than leaving a paused socket behind.
        if (!incoming.readableEnded) request.abort();
      });
      if (controller.signal.aborted) {
        abort();
        return;
      }
      try {
        const responseHeaders = new Headers();
        for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
          responseHeaders.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
        }
        const noBody =
          normalized.method === 'HEAD' || [204, 205, 304].includes(incoming.statusCode);
        const response = new Response(
          noBody ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>),
          {
            status: incoming.statusCode,
            statusText: incoming.statusMessage,
            headers: responseHeaders,
          },
        );
        returned = true;
        resolve(response);
        if (noBody) {
          cleanup();
          request.abort();
        }
      } catch (error) {
        fail(error as Error);
      }
    });
    controller.signal.addEventListener('abort', abort, { once: true });
    if (controller.signal.aborted) {
      abort();
      return;
    }
    if (normalized.body) {
      const upload = Readable.fromWeb(
        normalized.body as import('node:stream/web').ReadableStream<Uint8Array>,
      );
      upload.on('error', fail);
      request.once('close', () => upload.destroy());
      upload.pipe(request as unknown as Writable);
    } else request.end();
  });
}

const HOP_TOKEN_HEADER = 'x-closure-research-hop';
interface HopHeaders {
  requestId?: number;
  headers?: Record<string, string[]>;
}
const hopCaptures = new WeakMap<
  ResearchSessionWithFetch,
  { pending: Map<string, HopHeaders>; requests: Map<number, HopHeaders> }
>();

/** Dedicated-session hooks, installed once. Correlate by native ID, never URL:
 * simultaneous requests to one URL must not exchange their Set-Cookie headers.
 * The internal token is removed BEFORE wire I/O; ordinary research fetches have
 * no token and retain their existing headers/guard behavior. */
function captureSingleHopHeaders(research: ResearchSessionWithFetch) {
  const existing = hopCaptures.get(research);
  if (existing) return existing;
  const state = { pending: new Map<string, HopHeaders>(), requests: new Map<number, HopHeaders>() };
  research.webRequest?.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    const key = Object.keys(headers).find((name) => name.toLowerCase() === HOP_TOKEN_HEADER);
    if (key) {
      const pending = state.pending.get(headers[key]);
      delete headers[key];
      if (pending) {
        pending.requestId = details.id;
        state.requests.set(details.id, pending);
      }
    }
    callback({ requestHeaders: headers });
  });
  research.webRequest?.onHeadersReceived((details, callback) => {
    const pending = state.requests.get(details.id);
    if (pending) pending.headers = details.responseHeaders;
    callback({});
  });
  hopCaptures.set(research, state);
  return state;
}

/** One transport call on the research session (method/body are CALLER-tracked —
 *  the manual loop rewrites them per redirect hop). */
function fetchOnce(
  url: string,
  method: string,
  headers: Headers,
  body: RequestInit['body'],
  controller: AbortController,
  redirect: 'follow' | 'manual',
  credentials?: RequestCredentials,
): Promise<Response> {
  const research = getResearchSession();
  const fetchImpl =
    typeof research?.fetch === 'function'
      ? (u: string, i: RequestInit) => research.fetch!(u, i)
      : (u: string, i: RequestInit) => globalThis.fetch(u, i);
  return fetchImpl(url, {
    method,
    headers,
    body,
    signal: controller.signal,
    redirect,
    ...(credentials ? { credentials } : {}),
  } as RequestInit).then((response) => {
    // netFetch may already have returned its abort/deadline verdict while a
    // slow Session.fetch settles. Release that losing response without waiting
    // for cancel (a stalled cancel must not extend the caller's deadline).
    if (controller.signal.aborted) {
      try {
        void response.body?.cancel().catch(() => undefined);
      } catch {
        /* best-effort cleanup */
      }
    }
    return response;
  });
}

/**
 * Manual redirect loop with per-hop SSRF re-guard (P1). Every hop (including
 * hop 0) is guarded BEFORE the fetch fires; 30x Location headers are resolved
 * relative to the current URL; 303 (and per the fetch spec 301/302 for
 * non-GET/HEAD) rewrite the method to GET and drop the body; the hop budget
 * prevents redirect loops.
 */
async function followWithGuard(
  startUrl: string,
  init: RequestInit,
  headers: Headers,
  controller: AbortController,
  guard: (url: string) => Promise<void>,
  strictRedirect = true,
): Promise<Response> {
  let currentUrl = startUrl;
  let method = init.method ?? 'GET';
  let body = init.body;
  // Credentials (e.g. 'omit' for anonymous reader hops) ride EVERY hop — the
  // manual loop re-forwards them exactly like method/headers.
  const credentials = init.credentials;

  for (let hop = 0; hop <= NET_FETCH_MAX_REDIRECTS; hop += 1) {
    await guard(currentUrl);
    // The guard awaits real async work (DNS resolution). If the request was
    // aborted/timed out while it was pending, a LATE guard resolution must
    // not begin another fetch — issue the typed verdict instead.
    if (controller.signal.aborted) {
      throw new ResearchNetworkError(
        'abort',
        `逐跳守卫期间请求已中止，不再发起下一跳：${currentUrl}`,
      );
    }

    const res = await fetchOnce(
      currentUrl,
      method,
      headers,
      body,
      controller,
      'manual',
      credentials,
    );
    if (!REDIRECT_STATUSES.has(res.status)) {
      if (res.type === 'opaqueredirect' || res.status === 0) {
        if (strictRedirect) {
          // Strict mode (page reads): an opaque/status-0 answer cannot be
          // validated hop-by-hop — refuse BEFORE the automatic follow, at ANY
          // hop (a degraded answer mid-chain is just as unvalidatable).
          throw new ResearchNetworkError(
            'http-status',
            `opaque/status-0 响应在 strict 重定向模式下拒绝自动跟随：${currentUrl}`,
          );
        }
        if (hop === 0) {
          // Manual mode degraded on this transport — fall back to automatic
          // following from the current URL (callers' entry + final-URL guards
          // remain). Only on hop 0: after a guarded hop chain the manual
          // answers were real, so a status-0 here is a genuine anomaly.
          return fetchOnce(currentUrl, method, headers, body, controller, 'follow', credentials);
        }
      }
      return res;
    }

    // Manual-hop body cancel (root integration repair): the 30x hop's body is
    // dead weight once the Location is read — release the socket instead of
    // leaving the stream unread for GC to find.
    try {
      await res.body?.cancel();
    } catch {
      /* best-effort release */
    }

    const location = res.headers.get('location');
    if (!location) {
      throw new ResearchNetworkError(
        'http-status',
        `重定向响应（HTTP ${res.status}）缺少 Location 头：${currentUrl}`,
      );
    }
    let next: URL;
    try {
      next = new URL(location, currentUrl);
    } catch {
      throw new ResearchNetworkError(
        'http-status',
        `重定向 Location 非法（${location}）：${currentUrl}`,
      );
    }
    if (hop === NET_FETCH_MAX_REDIRECTS) {
      throw new ResearchNetworkError(
        'http-status',
        `重定向超过 ${NET_FETCH_MAX_REDIRECTS} 跳，已中止（疑似重定向循环）：${startUrl} → … → ${next.toString()}`,
      );
    }
    // Fetch-spec method rewrite: 303 always becomes GET; 301/302 demote
    // non-GET/HEAD to GET (307/308 preserve method + body).
    if (
      res.status === 303 ||
      ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')
    ) {
      method = 'GET';
      body = undefined;
      headers.delete('content-length');
      headers.delete('content-type');
    }
    currentUrl = next.toString();
  }
  // Unreachable — the hop budget throws inside the loop.
  throw new ResearchNetworkError('http-status', `重定向超出预算：${startUrl}`);
}

// ── Body budgets (P3) ──

/**
 * Read a response body with a hard byte cap. Content-Length is pre-checked
 * (an over-declared length fails BEFORE a byte is buffered); a lying or
 * chunked stream is cut the moment the cap is crossed (reader.cancel + typed
 * throw). Callers that pass the returned Response around MUST read through
 * this helper — the main process never buffers an unbounded body.
 * An optional signal covers the body after netFetch has returned its headers.
 */
export async function readBodyWithCap(
  response: Response,
  maxBytes: number,
  url?: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const abortError = () =>
    new ResearchNetworkError('abort', `响应体读取已取消${url ? `：${url}` : ''}`);
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => undefined);
    throw abortError();
  }
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ResearchNetworkError(
      'body-too-large',
      `响应体过大（Content-Length ${declared} 字节，超过 ${maxBytes} 上限）${url ? `：${url}` : ''}`,
    );
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let rejectAbort!: (error: Error) => void;
  const aborted = signal
    ? new Promise<never>((_, reject) => {
        rejectAbort = reject;
      })
    : undefined;
  const onAbort = () => {
    rejectAbort(abortError());
    // A source's cancel can itself stall. The abort verdict must not wait on it.
    void reader?.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const read = async (): Promise<Buffer> => {
    if (!response.body) {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > maxBytes) {
        throw new ResearchNetworkError(
          'body-too-large',
          `响应体过大（${buffer.length} 字节，超过 ${maxBytes} 上限）${url ? `：${url}` : ''}`,
        );
      }
      return buffer;
    }
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortError();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResearchNetworkError(
          'body-too-large',
          `响应体超过 ${maxBytes} 字节上限，已中止下载${url ? `：${url}` : ''}`,
        );
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  };
  try {
    return await (aborted ? Promise.race([read(), aborted]) : read());
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** `readBodyWithCap` + utf-8 decode (the common text consumer path). */
export async function readTextWithCap(
  response: Response,
  maxBytes: number,
  url?: string,
): Promise<string> {
  const buffer = await readBodyWithCap(response, maxBytes, url);
  return buffer.toString('utf-8');
}

/**
 * Opt-in non-2xx → typed error conversion (`reason: 'http-status'`). Handlers
 * that treat any non-2xx as failure call this on the returned Response; engine
 * adapters that degrade per-status inspect the Response themselves.
 */
export function expectOk(response: Response, url?: string): Response {
  if (!response.ok) {
    throw new ResearchNetworkError(
      'http-status',
      `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}：${url ?? response.url}`,
    );
  }
  return response;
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

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
