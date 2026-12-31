/**
 * Default-wiring boundary tests (root integration repair, 2026-10-19/20).
 *
 * These exercise the REAL production composition — real netFetch (manual
 * redirect loop, per-hop guard), real searchBoostHttp bounded read, real
 * service pipeline — over a MOCKED Electron research Session (fetch spy,
 * cookies, resolveProxy). Fake timers drive deadlines. This is NOT real-App/
 * live coverage: the Electron session is a fixture; what it proves is that
 * the default composition (not an injected httpGet honoring its own contract)
 * actually enforces the boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  sessionFetch,
  sessionCookies,
  sessionResolveProxy,
  setPartitionSession,
  dnsHookState,
  researchSessionOverride,
  makeMockSession,
} = vi.hoisted(() => {
  const cookieGet = vi.fn(async (_filter: { url: string }): Promise<unknown[]> => []);
  const state: {
    fetch: ReturnType<typeof vi.fn>;
    cookies: { get: typeof cookieGet };
    resolveProxy: ReturnType<typeof vi.fn>;
  } = {
    fetch: vi.fn(),
    cookies: { get: cookieGet },
    resolveProxy: vi.fn(async () => 'DIRECT'),
  };
  const dnsHookState: {
    handler: ((hostname: string) => Promise<{ address: string; family: number }[]>) | null;
  } = { handler: null };
  // Swappable ACTUAL session object for the session-identity test: non-null
  // makes getResearchSession hand out this distinct mock Session instead.
  const researchSessionOverride: { session: Electron.Session | null } = { session: null };
  // A fresh Session-shaped object sharing the SAME fetch/cookies/resolveProxy
  // mocks — distinct IDENTITY, identical observable behavior.
  const makeMockSession = (): Electron.Session =>
    ({
      fetch: state.fetch,
      cookies: state.cookies,
      resolveProxy: state.resolveProxy,
      setUserAgent: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
      setProxy: vi.fn().mockResolvedValue(undefined),
    }) as unknown as Electron.Session;
  return {
    sessionFetch: state.fetch,
    sessionCookies: state.cookies,
    sessionResolveProxy: state.resolveProxy,
    setPartitionSession: (proxy: string) => {
      state.resolveProxy.mockImplementation(async () => proxy);
    },
    dnsHookState,
    researchSessionOverride,
    makeMockSession,
  };
});

vi.mock('electron', () => ({
  net: { fetch: vi.fn() },
  session: {
    fromPartition: () => makeMockSession(),
  },
}));

// Read-through passthrough with an injectable session: the REAL
// getResearchSession (lazy singleton over the electron mock) stays the default;
// tests may hand out a DISTINCT actual mock Session object to prove the cache
// context binds the session identity, not just the resolveProxy route.
vi.mock('../main/research/researchSession', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/research/researchSession')>();
  return {
    ...actual,
    getResearchSession: (): Electron.Session =>
      researchSessionOverride.session ?? actual.getResearchSession(),
  };
});

// The transport-level SSRF guard (assertPublicHttpUrl inside searchBoostHttp)
// is REAL in this file — it resolves hostnames via node:dns. An intermittent
// sandbox EAI_AGAIN classifies as a KNOWN TRANSIENT failure and legitimately
// triggers the one same-session retry, which used to derange call-order
// assertions and once-value queues here. Pin the resolver to a public address
// (overridable per-test via dnsHookState.handler for guard-hang scenarios):
// the full literal/IPv6/public-range guard logic still runs; only DNS is
// deterministic (mirror of netGuard's own injected-resolver tests).
vi.mock('@closure/shell-core/research/netGuard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shell-core/research/netGuard')>();
  return {
    ...actual,
    assertPublicHttpUrl: async (url: string, allowlist?: readonly string[]) => {
      if (dnsHookState.handler) {
        try {
          const parsed = new URL(url);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            await dnsHookState.handler(parsed.hostname);
          }
        } catch {
          // Malformed URL falls through to actual.assertPublicHttpUrl.
        }
      }
      return actual.assertPublicHttpUrl(url, allowlist);
    },
  };
});

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (hostname: string) => {
    if (dnsHookState.handler) return dnsHookState.handler(hostname);
    return [{ address: '93.184.216.34', family: 4 }];
  }),
}));

import {
  __resetPageHostGateForTests,
  classifyNetworkFailure,
  createSearchBoostPageCache,
  netPageHttpGet,
  pageContextTokenForUrl,
  PAGE_ORIGIN_STAGE_MS,
  readSearchBoostPage,
  SearchBoostPageError,
  varyAllowsCaching,
  type SearchBoostPageCache,
} from '@closure/media-research/research/searchBoostPageService';
import { ResearchNetworkError } from '@closure/media-research/research/netFetch';
import { SsrfBlockedError } from '@closure/shell-core/research/netGuard';

const URL_A = 'https://example.com/a';

function okHtmlResponse(
  body = '<html><body><h1>标题</h1>' + '<p>段落事实。</p>'.repeat(20) + '</body></html>',
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

function redirectResponse(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 302, headers: { location, ...headers } });
}

/** ReadableStream that enqueues `chunks` then optionally stalls forever. */
function streamOf(chunks: string[], stall = false): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      if (!stall) controller.close();
    },
  });
}

/** Attach a handler NOW so timer-driven rejections never trip unhandled warnings. */
function track<T>(p: Promise<T>): Promise<T> {
  void p.catch(() => undefined);
  return p;
}

/** Fake-timer-aware await: drive virtual time so gate spacing/timers fire. */
async function settle<T>(p: Promise<T>, ms = 1500): Promise<T> {
  // Observe rejection BEFORE advancing fake time. Failures can settle while
  // the clock is advancing; delaying observation creates real unhandled
  // rejection events even when the later rejects assertion is correct.
  const observed = p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.advanceTimersByTimeAsync(ms);
  const result = await observed;
  if (!result.ok) throw result.error;
  return result.value;
}

function deps(cache: SearchBoostPageCache, extra: Record<string, unknown> = {}) {
  return {
    guard: async () => {},
    cache,
    hasSessionCookies: async () => false,
    pageContextToken: async () => 'ctx-test',
    ...extra,
  };
}

beforeEach(() => {
  // mockReset (not clearAllMocks): pending mockResolvedValueOnce queues from
  // earlier tests MUST NOT leak into the next test's call sequence; the gate
  // reset clears per-host marks poisoned by earlier fake-clock advances.
  __resetPageHostGateForTests();
  dnsHookState.handler = null;
  researchSessionOverride.session = null;
  sessionFetch.mockReset();
  sessionResolveProxy.mockReset().mockImplementation(async () => 'DIRECT');
  sessionCookies.get.mockReset().mockImplementation(async () => []);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ── Repair #1: bounded headers+body deadline in the DEFAULT wiring ──

describe('default wiring — bounded read (headers AND body under one deadline)', () => {
  it('headers succeed, body stalls forever → canceled at the per-request deadline, typed timeout, nothing cached', async () => {
    sessionFetch.mockResolvedValueOnce(
      new Response(streamOf(['<html><body>'], true), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const cache = createSearchBoostPageCache();
    const pending = track(readSearchBoostPage(URL_A, {}, deps(cache)));
    // Run microtasks to let headers arrive + body read start hanging.
    await vi.advanceTimersByTimeAsync(50);
    // At the request deadline (15s cap) the transport's timer aborts the read.
    await expect(settle(pending, 21_000)).rejects.toMatchObject({ kind: 'timeout' });
    expect(cache.size()).toBe(0);
  });

  it('whole-call watchdog cuts a transport that ignores its own deadline (overall 40s)', async () => {
    // Injected httpGet that HANGS forever and ignores signal+timeout — only
    // the service-level watchdog (abort race) can end the read.
    const hang = new Promise<never>(() => undefined);
    const cache = createSearchBoostPageCache();
    const pending = track(readSearchBoostPage(URL_A, {}, { ...deps(cache), httpGet: () => hang }));
    await expect(settle(pending, 41_000)).rejects.toMatchObject({
      kind: 'timeout',
      terminal: true,
    });
    expect(cache.size()).toBe(0);
  });

  it('mid-read caller abort is terminal; listener + watchdog cleaned up (no late cache)', async () => {
    const controller = new AbortController();
    sessionFetch.mockImplementationOnce(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('<html>')); /* stall: never close */
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
    });
    const cache = createSearchBoostPageCache();
    const pending = track(readSearchBoostPage(URL_A, { signal: controller.signal }, deps(cache)));
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await expect(settle(pending, 500)).rejects.toMatchObject({ kind: 'abort', terminal: true });
    controller.abort(); // second abort is a no-op post-detach
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cache.size()).toBe(0); // no late success published
    // Stream release itself is NOT asserted here: the losing bounded read
    // holds the stream reader, and in production the fetch signal ERRORS the
    // body (rather than calling source cancel()) — a signal-unaware mock
    // stream cannot represent either, so asserting a cancel flag would test
    // the mock, not the transport. The transport's release attempt is
    // best-effort by design (locked-stream cancel throws and is swallowed).
  });
});

// ── Repair #4: guarded final URL from the ACTUAL last hop ──

describe('default wiring — locally guarded redirect tracking', () => {
  it('finalUrl is the last GUARDED hop, not Response.url (empty/wrong .url ignored)', async () => {
    sessionFetch.mockImplementation(async (url: unknown) => {
      if (String(url).includes('/real')) {
        return new Response('<html><body><h1>终点</h1><p>正文事实。</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'x-resolved': 'final' },
        });
      }
      return redirectResponse('https://example.com/real');
    });
    const cache = createSearchBoostPageCache();
    const read = await settle(readSearchBoostPage(URL_A, {}, deps(cache)), 2_000);
    expect(read.finalUrl).toBe('https://example.com/real');
    expect(read.content).toContain('# 终点');
    // Exactly the two guarded physical calls — no ghost retry on the origin.
    expect(sessionFetch.mock.calls.map((c) => String(c[0]))).toEqual([
      URL_A,
      'https://example.com/real',
    ]);
  });

  it('credentials:omit reaches the actual session.fetch for ANONYMOUS (reader) requests', async () => {
    sessionFetch.mockImplementation(async (url: unknown) => {
      if (String(url).includes('r.jina.ai')) {
        return new Response(
          'Title: t\nURL Source: https://example.com/a\nMarkdown Content:\n\n# Reader 正文\n' +
            '读者段落事实。'.repeat(10),
          { status: 200, headers: { 'content-type': 'text/plain' } },
        );
      }
      return new Response(null, { status: 500 });
    });
    const cache = createSearchBoostPageCache();
    const read = await settle(
      readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(cache)),
      2_000,
    );
    expect(read.via).toBe('reader');
    const readerCall = sessionFetch.mock.calls.find((c) => String(c[0]).includes('r.jina.ai'));
    expect(readerCall).toBeDefined();
    const init = (readerCall?.[1] ?? {}) as RequestInit;
    expect(init.credentials).toBe('omit');
    // The ORIGIN call carries no credentials flag (session default) and no auth header.
    const originInit = (sessionFetch.mock.calls[0]?.[1] ?? {}) as RequestInit;
    expect(new Headers(originInit.headers).get('authorization')).toBeNull();
    // x-return-format restored (upstream reader contract).
    expect(new Headers(init.headers).get('x-return-format')).toBe('markdown');
    // One origin attempt + one reader call — no retry fanout on the 500.
    expect(sessionFetch.mock.calls).toHaveLength(2);
  });

  it('reader-declared URLs never gain allowlist trust (guarded with an EMPTY allowlist)', async () => {
    sessionFetch.mockImplementation(async (url: unknown) => {
      if (String(url).includes('r.jina.ai')) {
        return new Response(
          'Title: t\nURL Source: http://127.0.0.1:8888/secret\nMarkdown Content:\n\n# Reader 正文\n' +
            '读者段落事实。'.repeat(10),
          { status: 200, headers: { 'content-type': 'text/plain' } },
        );
      }
      return new Response(null, { status: 500 });
    });
    const cache = createSearchBoostPageCache();
    // Allowlist contains 127.0.0.1:8888 (the sanctioned localhost probe) — a
    // reader DECLARATION of that origin must NOT inherit the trust.
    const read = await settle(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        {
          ...deps(cache),
          allowlist: ['127.0.0.1:8888'],
        },
      ),
      2_000,
    );
    expect(read.via).toBe('reader');
    expect(read.finalUrl).toBe(URL_A); // declaration never replaced the validated URL
  });

  // ── Root supplement (2026-10-20): SSRF terminality through the REAL cause
  // chain + strict opaque-redirect refusal + abort during a pending hop guard.

  it('nested SSRF guard refusal through the REAL composition: terminal blocked, no retry, no reader', async () => {
    // Public first hop → 302 → disallowed file: scheme target. The transport guard
    // (real assertPublicHttpUrl) rejects the redirect hop inside netFetch's
    // manual loop; netFetch wraps it as ResearchNetworkError('network',
    // {cause: SsrfBlockedError}) — the SSRF verdict must stay TERMINAL
    // through that wrap (root supplement: no compatibility retry, no reader).
    sessionFetch.mockImplementation(async (url: unknown) =>
      String(url) === URL_A
        ? redirectResponse('file:///etc/passwd')
        : new Response(null, { status: 200 }),
    );
    const cache = createSearchBoostPageCache();
    const read = readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(cache));
    await expect(settle(read, 2_000)).rejects.toMatchObject({ kind: 'blocked', terminal: true });
    expect(sessionFetch).toHaveBeenCalledTimes(1); // no compatibility retry on a guard refusal
    expect(sessionFetch.mock.calls.some((c) => String(c[0]).includes('r.jina.ai'))).toBe(false); // no reader relay
    expect(cache.size()).toBe(0);
  });

  it('classifyNetworkFailure: netFetch-wrapped SsrfBlockedError classifies ssrf (terminal), never transient', async () => {
    const ssrf = new SsrfBlockedError(
      'http://10.0.0.1/x',
      'private-ip',
      '私网地址拦截：http://10.0.0.1/x',
    );
    const wrapped = new ResearchNetworkError(
      'network',
      '网络请求失败：https://example.com/a（私网地址拦截）',
      { cause: ssrf },
    );
    expect(classifyNetworkFailure(wrapped)).toBe('ssrf');
    expect(classifyNetworkFailure(ssrf)).toBe('ssrf');
  });

  it('strict redirect mode refuses opaque/status-0 answers instead of auto-following (no reader bypass)', async () => {
    // Duck-typed status-0/opaque response (Response constructor cannot
    // produce status 0). Strict page reads must REFUSE before the legacy
    // automatic-follow fallback — an unvalidated hop chain never runs and the
    // refusal never turns into an unguarded reader relay.
    sessionFetch.mockImplementation(
      async () =>
        ({
          status: 0,
          ok: false,
          type: 'opaqueredirect',
          headers: new Headers(),
          body: null,
        }) as unknown as Response,
    );
    const cache = createSearchBoostPageCache();
    await expect(
      settle(readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(cache)), 2_000),
    ).rejects.toMatchObject({ kind: 'http', terminal: true });
    expect(sessionFetch).toHaveBeenCalledTimes(1); // NO automatic follow fetch
    expect(sessionFetch.mock.calls.some((c) => String(c[0]).includes('r.jina.ai'))).toBe(false);
    expect(cache.size()).toBe(0);
  });

  it('abort while a per-hop guard awaits: a LATE guard resolution must not begin another fetch', async () => {
    sessionFetch.mockImplementation(async (url: unknown) =>
      String(url) === URL_A
        ? redirectResponse('https://hang-host.example/b')
        : new Response('<html><body><p>正文事实。</p></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
    );
    let releaseGuard: ((addrs: { address: string; family: number }[]) => void) | undefined;
    dnsHookState.handler = (hostname) =>
      hostname === 'hang-host.example'
        ? new Promise((resolve) => {
            releaseGuard = resolve;
          })
        : Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    const controller = new AbortController();
    const cache = createSearchBoostPageCache();
    const pending = track(readSearchBoostPage(URL_A, { signal: controller.signal }, deps(cache)));
    // Hop 0 completes (302); the hop-1 guard awaits the hung DNS promise.
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    releaseGuard?.([{ address: '93.184.216.34', family: 4 }]); // guard resolves AFTER the abort
    await expect(settle(pending, 1_000)).rejects.toMatchObject({ kind: 'abort', terminal: true });
    expect(sessionFetch).toHaveBeenCalledTimes(1); // late guard resolution fired NO second fetch
    expect(cache.size()).toBe(0);
  });
});

// ── Repair #2: context-scoped cache + privacy at every locally relevant hop ──

describe('default wiring — privacy-context cache identity', () => {
  it('successful anonymous public read ACTUALLY caches (default context, not disabled)', async () => {
    sessionFetch.mockResolvedValueOnce(okHtmlResponse());
    const cache = createSearchBoostPageCache();
    await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    // Default token = resolveProxy('DIRECT') hash — real production path.
    expect(cache.size()).toBe(1);
    const read2 = await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    expect(read2.cacheHit).toBe(true);
    expect(sessionFetch).toHaveBeenCalledTimes(1);
  });

  it('proxy/PAC route change → context token changes → cache MISS', async () => {
    sessionFetch.mockImplementation(async () => okHtmlResponse());
    const cache = createSearchBoostPageCache();
    await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    setPartitionSession('PROXY 127.0.0.1:7890');
    const read2 = await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    expect(read2.cacheHit).toBe(false);
    expect(sessionFetch).toHaveBeenCalledTimes(2);
  });

  it('cookies arriving at the REDIRECT TARGET after store → hit path bypasses the stale entry', async () => {
    sessionFetch.mockImplementation(async (url: unknown) => {
      if (String(url).endsWith('/logged-in')) {
        return okHtmlResponse();
      }
      if (String(url) === URL_A) {
        return redirectResponse('https://example.com/logged-in');
      }
      // The cookie-triggered bypass re-reads — fresh 200 fallback.
      return new Response('<html><body><h1>重读</h1><p>段落事实。</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });
    const cache = createSearchBoostPageCache();
    const first = await settle(
      readSearchBoostPage(
        URL_A,
        {},
        { ...deps(cache), pageContextToken: undefined, hasSessionCookies: undefined },
      ),
      2_000,
    );
    expect(first.cacheHit).toBe(false);
    expect(cache.size()).toBe(1);
    // Now a cookie exists for the FINAL url (not the requested one).
    sessionCookies.get.mockImplementation(async (filter) =>
      String((filter as { url: string }).url).includes('logged-in') ? [{ name: 'SID' }] : [],
    );
    const second = await settle(
      readSearchBoostPage(
        URL_A,
        {},
        { ...deps(cache), pageContextToken: undefined, hasSessionCookies: undefined },
      ),
      2_000,
    );
    expect(second.cacheHit).toBe(false); // bypassed — fresh read
    expect(
      sessionFetch.mock.calls.filter((c) => String(c[0]).includes('example.com')).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('private/allowlisted endpoints and credential-suspect query URLs are never STORED (positive control: read SUCCEEDS)', async () => {
    sessionFetch.mockImplementation(async () => okHtmlResponse());
    const cache = createSearchBoostPageCache();
    // Positive control: the local endpoint is ALLOWLISTED, so the real
    // transport guard admits it and the read genuinely succeeds — proving the
    // exclusion is the STORE gate, not a guard refusal masquerading as one.
    const localRead = await settle(
      readSearchBoostPage(
        'http://127.0.0.1:8888/search?q=x',
        {},
        {
          ...deps(cache),
          pageContextToken: undefined,
          allowlist: ['127.0.0.1:8888'],
        },
      ),
      2_000,
    );
    expect(localRead.via).toBe('origin');
    expect(localRead.content.length).toBeGreaterThan(0);
    expect(cache.size()).toBe(0); // allowlisted-local endpoint — never stored despite a successful read
    await settle(
      readSearchBoostPage(
        'https://example.com/doc?token=abc',
        {},
        { ...deps(cache), pageContextToken: undefined },
      ),
      2_000,
    );
    expect(cache.size()).toBe(0); // credential-suspect query
  });

  it('UNKNOWN session/proxy context (resolveProxy unavailable) → fail closed: no cache read or write', async () => {
    sessionResolveProxy.mockImplementation(async () => {
      throw new Error('no session');
    });
    sessionFetch.mockImplementation(async () => okHtmlResponse());
    const cache = createSearchBoostPageCache();
    const read = await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    expect(read.cacheHit).toBe(false);
    expect(read.via).toBe('origin');
    expect(cache.size()).toBe(0); // not stored under 'unknown'
  });

  it('cache identity binds the ACTUAL Session object: distinct Session + SAME route → miss; same object → hit', async () => {
    // Root supplement (2026-10-20): a route-only token gives two DIFFERENT
    // Session objects with identical resolveProxy output the same cache
    // identity. The token must fold in an opaque per-actual-Session identity.
    sessionFetch.mockImplementation(async () => okHtmlResponse());
    const cache = createSearchBoostPageCache();
    const first = await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    expect(first.cacheHit).toBe(false);
    expect(cache.size()).toBe(1);
    // Distinct ACTUAL mock Session object — SAME 'DIRECT' route, no cookies,
    // same fetch/cookies spies (identical observable behavior otherwise).
    researchSessionOverride.session = makeMockSession();
    const second = await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    expect(second.cacheHit).toBe(false); // session identity rotated → MISS
    expect(second.via).toBe('origin');
    expect(sessionFetch).toHaveBeenCalledTimes(2); // genuinely re-fetched
    expect(cache.size()).toBe(2); // stored again under the rotated context
    // The SAME object again: stable identity → HIT, no further fetch.
    const third = await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    expect(third.cacheHit).toBe(true);
    expect(sessionFetch).toHaveBeenCalledTimes(2);
    // Interleaved rotation (review note): back to the ORIGINAL singleton
    // object — its label was never perturbed, so the FIRST entry still hits.
    researchSessionOverride.session = null;
    const fourth = await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    expect(fourth.cacheHit).toBe(true);
    expect(sessionFetch).toHaveBeenCalledTimes(2); // identity is per-object, not "changed once"
  });

  it('unknown context ALSO blocks the relay: jina enabled + resolveProxy dead → ZERO r.jina.ai calls', async () => {
    sessionResolveProxy.mockImplementation(async () => {
      throw new Error('no session');
    });
    sessionFetch.mockImplementation(async (url: unknown) => {
      if (String(url).includes('r.jina.ai')) {
        return new Response('# Reader 正文\n' + '读者段落事实。'.repeat(10), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      return new Response(null, { status: 500 }); // origin fails → reader would be next
    });
    const cache = createSearchBoostPageCache();
    await expect(
      settle(
        readSearchBoostPage(
          URL_A,
          { jinaFallbackEnabled: true },
          { ...deps(cache), pageContextToken: undefined },
        ),
        2_000,
      ),
    ).rejects.toMatchObject({ kind: 'http' });
    expect(sessionFetch.mock.calls.some((c) => String(c[0]).includes('r.jina.ai'))).toBe(false);
    expect(cache.size()).toBe(0);
  });

  it('a proxy/PAC change affecting ONLY the reader route misses the jina-scoped cache', async () => {
    let readerRoute = 'DIRECT';
    sessionResolveProxy.mockImplementation(async (url: unknown) =>
      String(url).includes('r.jina.ai') ? readerRoute : 'DIRECT',
    );
    sessionFetch.mockImplementation(async (url: unknown) => {
      if (String(url).includes('r.jina.ai')) {
        return new Response(
          'Title: t\nURL Source: https://example.com/a\nMarkdown Content:\n\n# Reader 正文\n' +
            '读者段落事实。'.repeat(10),
          { status: 200, headers: { 'content-type': 'text/plain' } },
        );
      }
      return new Response(null, { status: 500 }); // origin 500 → reader wins
    });
    const cache = createSearchBoostPageCache();
    const first = await settle(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        { ...deps(cache), pageContextToken: undefined },
      ),
      2_000,
    );
    expect(first.via).toBe('reader');
    expect(cache.size()).toBe(1);
    // Same target route, DIFFERENT reader-endpoint route — the relay-body
    // cache identity must rotate (miss), never alias across reader routes.
    readerRoute = 'PROXY 127.0.0.1:7890';
    const second = await settle(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        { ...deps(cache), pageContextToken: undefined },
      ),
      2_000,
    );
    expect(second.cacheHit).toBe(false);
    expect(second.via).toBe('reader');
  });

  it('reader policy change (off ↔ jina) scopes the cache keys apart', async () => {
    sessionFetch.mockImplementation(async () => okHtmlResponse());
    const cache = createSearchBoostPageCache();
    await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    const jinaRead = await settle(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        { ...deps(cache), pageContextToken: undefined },
      ),
      2_000,
    );
    expect(jinaRead.cacheHit).toBe(false); // different policy scope
  });

  it('allowlist REVOCATION (guard now rejects) bypasses a would-be cache hit → fresh read', async () => {
    sessionFetch.mockImplementation(async () => okHtmlResponse());
    const cache = createSearchBoostPageCache();
    // Read 1: guard passes, caches.
    await settle(
      readSearchBoostPage(URL_A, {}, { ...deps(cache), pageContextToken: undefined }),
      2_000,
    );
    expect(cache.size()).toBe(1);
    // Read 2: the guard now rejects the URL (policy/DNS revocation) — the hit
    // path must BYPASS the stale entry and re-read from origin.
    const read2 = await settle(
      readSearchBoostPage(
        URL_A,
        {},
        {
          ...deps(cache),
          pageContextToken: undefined,
          guard: async (u: string) => {
            throw new SsrfBlockedError(u, 'private-ip', `私网地址拦截：${u}`);
          },
        },
      ),
      2_000,
    );
    expect(read2.cacheHit).toBe(false);
    expect(read2.via).toBe('origin');
    expect(sessionFetch).toHaveBeenCalledTimes(2); // a fresh fetch really happened
  });

  it('mid-READER abort is terminal: no cache, no late reader success', async () => {
    sessionFetch.mockImplementation(async (url: unknown) => {
      if (String(url).includes('r.jina.ai')) {
        // Reader body stalls forever — only cancellation ends it.
        return new Response(
          streamOf(
            ['Title: t\nURL Source: https://example.com/a\nMarkdown Content:\n\n# Reader 正'],
            true,
          ),
          { status: 200, headers: { 'content-type': 'text/plain' } },
        );
      }
      return new Response(null, { status: 500 });
    });
    const controller = new AbortController();
    const cache = createSearchBoostPageCache();
    const pending = track(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true, signal: controller.signal },
        deps(cache),
      ),
    );
    await vi.advanceTimersByTimeAsync(100); // origin 500 → reader body read hanging
    controller.abort();
    await expect(settle(pending, 1_000)).rejects.toMatchObject({ kind: 'abort', terminal: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cache.size()).toBe(0); // no late reader success cached
    expect(sessionFetch).toHaveBeenCalledTimes(2); // origin + reader only
  });

  it('abort during the reader-route context await is TYPED terminal abort (never swallowed, never hangs)', async () => {
    sessionFetch.mockImplementation(async () => okHtmlResponse());
    let releaseReaderToken: (() => void) | undefined;
    let readerTokenCalls = 0;
    const cache = createSearchBoostPageCache();
    const controller = new AbortController();
    const pending = track(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true, signal: controller.signal },
        {
          ...deps(cache),
          // Target-URL token resolves; the reader-endpoint token hangs until we
          // release it — the abort landing during that await must end the read.
          pageContextToken: (url: string) => {
            if (String(url).includes('r.jina.ai')) {
              readerTokenCalls += 1;
              return new Promise<string>((resolve) => {
                releaseReaderToken = () => resolve('ctx-reader');
              });
            }
            return Promise.resolve('ctx-target');
          },
        },
      ),
    );
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await expect(settle(pending, 1_000)).rejects.toMatchObject({ kind: 'abort', terminal: true });
    expect(readerTokenCalls).toBe(1);
    expect(sessionFetch).toHaveBeenCalledTimes(0); // the read died in the context stage — no fetch at all
    releaseReaderToken?.();
  });

  it('cookies at a MIDDLE redirect hop exclude the store (3-hop chain, guardedHops plumbing)', async () => {
    sessionFetch.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.endsWith('/hop2')) return redirectResponse('https://example.com/real');
      if (u.endsWith('/real')) return okHtmlResponse();
      return redirectResponse('https://example.com/hop2'); // /a → hop2 → real
    });
    // A session cookie exists for the MIDDLE hop only (neither request nor final URL).
    sessionCookies.get.mockImplementation(async (filter) =>
      String((filter as { url: string }).url).includes('/hop2') ? [{ name: 'SID' }] : [],
    );
    const cache = createSearchBoostPageCache();
    const read = await settle(
      readSearchBoostPage(
        URL_A,
        {},
        {
          ...deps(cache),
          pageContextToken: undefined,
          hasSessionCookies: undefined, // real cookie lookup
        },
      ),
      2_000,
    );
    expect(read.via).toBe('origin'); // the read itself succeeded through all 3 hops
    expect(read.finalUrl).toBe('https://example.com/real');
    expect(cache.size()).toBe(0); // cookie at the middle hop → never stored
  });
});

// ── Repair #3: TLS terminal / transient retry / unknown fail-closed ──

describe('transport failure classification + retry/relay policy', () => {
  it('classifyNetworkFailure: nested TLS cause chains are tls; known transients; unknowns fail closed', () => {
    const tlsCause = new Error('net::ERR_CERT_AUTHORITY_INVALID');
    (tlsCause as Error & { code?: string }).code = 'ERR_TLS_CERT_AUTHORITY_INVALID';
    const tlsWrapped = new ResearchNetworkError('network', '网络请求失败：x', { cause: tlsCause });
    expect(classifyNetworkFailure(tlsWrapped)).toBe('tls');

    const expired = new ResearchNetworkError('network', 'x', {
      cause: new Error('certificate has expired'),
    });
    expect(classifyNetworkFailure(expired)).toBe('tls');

    const reset = new ResearchNetworkError('network', 'x', {
      cause: (() => {
        const e = new Error('read ECONNRESET');
        (e as Error & { code?: string }).code = 'ECONNRESET';
        return e;
      })(),
    });
    expect(classifyNetworkFailure(reset)).toBe('transient');

    const mystery = new ResearchNetworkError('network', 'x', { cause: new Error('something odd') });
    expect(classifyNetworkFailure(mystery)).toBe('unknown');
  });

  it('TLS failure: TERMINAL — no compatibility retry, no reader relay (even with Jina ON)', async () => {
    const tlsCause = new Error('net::ERR_SSL_PROTOCOL_ERROR');
    (tlsCause as Error & { code?: string }).code = 'ERR_SSL_PROTOCOL_ERROR';
    const calls: string[] = [];
    const httpGet = async (url: string): Promise<never> => {
      calls.push(url);
      throw new ResearchNetworkError('network', 'TLS 握手失败', { cause: tlsCause });
    };
    const cache = createSearchBoostPageCache();
    await expect(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        { ...deps(cache), httpGet: httpGet as never },
      ),
    ).rejects.toMatchObject({ kind: 'tls', terminal: true });
    expect(calls).toEqual([URL_A]); // no retry, no r.jina.ai call
  });

  it('known transient: EXACTLY one retry; unknown network class: NO retry and NO relay (fail closed)', async () => {
    // transient → retry once
    const transientUrls: string[] = [];
    const transientGet = async (url: string): Promise<never> => {
      transientUrls.push(url);
      if (transientUrls.length === 1) {
        const e = new Error('read ECONNRESET');
        (e as Error & { code?: string }).code = 'ECONNRESET';
        throw new ResearchNetworkError('network', 'x', { cause: e });
      }
      if (transientUrls.length === 2) {
        throw new ResearchNetworkError('network', 'x', { cause: e2('ECONNRESET') });
      }
      throw new Error('unreachable beyond the reader call');
    };
    function e2(code: string): Error & { code?: string } {
      const e = new Error(code) as Error & { code?: string };
      e.code = code;
      return e;
    }
    const cache1 = createSearchBoostPageCache();
    await expect(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        { ...deps(cache1), httpGet: transientGet as never },
      ),
    ).rejects.toMatchObject({ kind: 'network' });
    // Exact sequence (URL-identified, not a bare counter): origin, ONE retry,
    // then the reader backup — a still-transient origin may relay (only TLS
    // terminal / unknown fail closed).
    expect(transientUrls).toEqual([URL_A, URL_A, 'https://r.jina.ai/' + encodeURIComponent(URL_A)]);

    // unknown → no retry, no relay
    let unknownCalls = 0;
    const unknownGet = async (): Promise<never> => {
      unknownCalls += 1;
      throw new ResearchNetworkError('network', 'mystery', {
        cause: new Error('opaque internal failure'),
      });
    };
    const cache2 = createSearchBoostPageCache();
    await expect(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        { ...deps(cache2), httpGet: unknownGet as never },
      ),
    ).rejects.toMatchObject({ kind: 'network' });
    expect(unknownCalls).toBe(1);
  });

  it('URL text never skews classification: ssl-named host + ECONNRESET stays transient; retry attempt-2 TLS stays terminal', async () => {
    // Review finding: transport messages embed the request URL — a host named
    // ssl.example.com used to flip every failure there to terminal 'tls'.
    // No-space variant first: the strip must stop at the full-width paren and
    // NOT eat the parenthetical diagnostic along with the URL.
    const noSpace = new ResearchNetworkError(
      'network',
      '网络请求失败：https://ssl.example.com/x（ECONNRESET）',
    );
    expect(classifyNetworkFailure(noSpace)).toBe('transient');
    const transient = new ResearchNetworkError(
      'network',
      '网络请求失败：https://ssl.example.com/x（read ECONNRESET）',
    );
    expect(classifyNetworkFailure(transient)).toBe('transient');
    // And the real TLS signal still wins when it IS a TLS failure.
    const tlsCause = new Error('tls error');
    (tlsCause as Error & { code?: string }).code = 'ERR_TLS_CONNECTION_FAILED';
    expect(
      classifyNetworkFailure(
        new ResearchNetworkError('network', '网络请求失败：https://example.com/x', {
          cause: tlsCause,
        }),
      ),
    ).toBe('tls');

    // Auditor finding: a TLS failure arriving on the RETRY attempt (attempt 1
    // transient, attempt 2 TLS) must stay TERMINAL — never relay-eligible.
    const attemptUrls: string[] = [];
    const escalatingGet = async (url: string): Promise<never> => {
      attemptUrls.push(url);
      if (attemptUrls.length === 1) {
        const e = new Error('read ECONNRESET');
        (e as Error & { code?: string }).code = 'ECONNRESET';
        throw new ResearchNetworkError('network', 'x', { cause: e });
      }
      const t = new Error('handshake');
      (t as Error & { code?: string }).code = 'ERR_SSL_PROTOCOL_ERROR';
      throw new ResearchNetworkError('network', 'TLS 握手失败', { cause: t });
    };
    const cache = createSearchBoostPageCache();
    await expect(
      readSearchBoostPage(
        URL_A,
        { jinaFallbackEnabled: true },
        { ...deps(cache), httpGet: escalatingGet as never },
      ),
    ).rejects.toMatchObject({ kind: 'tls', terminal: true });
    expect(attemptUrls).toEqual([URL_A, URL_A]); // retry happened, but NO reader call after its TLS failure
  });

  it('origin stage (20s) expiry: a transient failure arriving after the stage gets NO retry', async () => {
    // Injected httpGet that rejects TRANSIENT only after the 20 s origin
    // stage has fully elapsed — the retry must never be started.
    let calls = 0;
    const lateTransient = (_url: string): Promise<never> =>
      new Promise((_resolve, reject) => {
        calls += 1;
        setTimeout(() => {
          const e = new Error('read ECONNRESET');
          (e as Error & { code?: string }).code = 'ECONNRESET';
          reject(new ResearchNetworkError('network', 'late transient', { cause: e }));
        }, PAGE_ORIGIN_STAGE_MS + 500);
      });
    const cache = createSearchBoostPageCache();
    await expect(
      settle(
        readSearchBoostPage(URL_A, {}, { ...deps(cache), httpGet: lateTransient as never }),
        PAGE_ORIGIN_STAGE_MS + 2_000,
      ),
    ).rejects.toMatchObject({ kind: 'network' });
    expect(calls).toBe(1); // stage expired — no second attempt
  });
});

// ── Repair #5: reader-hop privacy regexes actually work (no control bytes) ──

describe('reader/origin privacy gating — verified literals', () => {
  it('varyAllowsCaching: safe allowlist only; * and any other field refuse', () => {
    expect(varyAllowsCaching(null)).toBe(true);
    expect(varyAllowsCaching(undefined)).toBe(true);
    expect(varyAllowsCaching('')).toBe(true);
    expect(varyAllowsCaching('Accept-Encoding')).toBe(true);
    expect(varyAllowsCaching('accept-encoding')).toBe(true);
    expect(varyAllowsCaching('*')).toBe(false);
    expect(varyAllowsCaching('User-Agent')).toBe(false);
    expect(varyAllowsCaching('Cookie')).toBe(false);
    expect(varyAllowsCaching('Accept-Encoding, User-Agent')).toBe(false);
  });

  it('reader response with no-store/private/Set-Cookie/* is delivered but NEVER cached (real regex path)', async () => {
    const privacyCases: Record<string, string>[] = [
      { 'cache-control': 'no-store' },
      { 'cache-control': 'private' },
      { 'set-cookie': 'RATELIMIT=x' },
      { vary: '*' },
    ];
    for (const headers of privacyCases) {
      sessionFetch.mockReset();
      sessionFetch.mockImplementation(async (url: unknown) => {
        if (String(url).includes('r.jina.ai')) {
          return new Response(
            'Title: t\nURL Source: https://example.com/a\nMarkdown Content:\n\n# Reader 正文\n' +
              '读者段落事实。'.repeat(10),
            { status: 200, headers: { 'content-type': 'text/plain', ...headers } },
          );
        }
        return new Response(null, { status: 500 });
      });
      const cache = createSearchBoostPageCache();
      const read = await settle(
        readSearchBoostPage(URL_A, { jinaFallbackEnabled: true }, deps(cache)),
        2_000,
      );
      expect(read.via, JSON.stringify(headers)).toBe('reader');
      expect(cache.size(), JSON.stringify(headers)).toBe(0);
    }
  });

  it('zero C0 control bytes in the module sources (backspace regression guard)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('node:fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require('node:path');
    // Built from char codes so the guard's own source carries no control chars.
    const c0 = new RegExp(
      `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}]`,
    );
    // The same corruption class hit regex literals in sibling files too —
    // scan every repair-touched research module, not just the service.
    for (const file of ['searchBoostPageService.ts', 'searchBoostTransport.ts', 'netFetch.ts']) {
      const src = fs.readFileSync(path.join(__dirname, '../main/research/', file), 'latin1');
      expect(c0.test(src), file).toBe(false);
    }
  });
});

// ── netPageHttpGet unit: the concrete default transport seam ──

describe('netPageHttpGet — concrete bounded byte GET', () => {
  it('returns bytes/headers/set-cookie/finalUrl from the real transport', async () => {
    sessionFetch.mockResolvedValueOnce(
      new Response('<html>ok</html>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'set-cookie': 'A=1' },
      }),
    );
    const out = await netPageHttpGet('https://example.com/x', {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      allowlist: [],
    });
    expect(out.status).toBe(200);
    expect(out.ok).toBe(true);
    expect(Buffer.from(out.bytes).toString('utf8')).toBe('<html>ok</html>');
    expect(out.setCookie).toEqual(['A=1']);
    expect(out.finalUrl).toBe('https://example.com/x');
  });

  it('context token hashes the resolveProxy route and never leaks it raw', async () => {
    const token = await pageContextTokenForUrl('https://example.com/x');
    expect(token).toMatch(/^[0-9a-f]{24}$/);
    expect(token).not.toContain('DIRECT');
    setPartitionSession('PROXY user:pass@proxy.internal:8080');
    const token2 = await pageContextTokenForUrl('https://example.com/x');
    expect(token2).not.toStrictEqual(token);
    expect(token2).not.toContain('proxy.internal');
    expect(token2).not.toContain('user:pass');
  });
});

// ── SearchBoostPageError tls kind sanity ──

describe('SearchBoostPageError tls kind', () => {
  it('carries terminal tls classification', () => {
    const err = new SearchBoostPageError('tls', 'TLS 失败', true);
    expect(err.kind).toBe('tls');
    expect(err.terminal).toBe(true);
  });
});
