import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route } from 'playwright-core';
const { fetch, lookup } = vi.hoisted(() => ({ fetch: vi.fn(), lookup: vi.fn() }));
vi.mock('electron', async () => {
  const { requestFromFetch, singleHopWebRequest } = await import('./browserTransportFixture');
  return {
    net: { request: requestFromFetch(fetch) },
    session: {
      fromPartition: () => ({
        fetch,
        webRequest: { onBeforeRequest: vi.fn(), ...singleHopWebRequest },
      }),
    },
  };
});
vi.mock('node:dns/promises', () => ({ lookup }));
vi.mock('../main/db/index', () => ({ closeDb: vi.fn() }));
import { netFetch } from '../main/research/netFetch';
import { assertPublicHttpUrl } from '../main/research/netGuard';
import { fulfillResearchRoute, type BrowserNetworkOptions } from '../main/research/browser/network';

function routeFor(
  url: string,
  method = 'GET',
  headers: Record<string, string> = {},
  body: Buffer | null = null,
) {
  const fulfill = vi.fn().mockResolvedValue(undefined),
    abort = vi.fn().mockResolvedValue(undefined);
  const request = {
    url: () => url,
    method: () => method,
    allHeaders: async () => headers,
    postDataBuffer: () => body,
  };
  return { route: { request: () => request, fulfill, abort } as unknown as Route, fulfill, abort };
}
function options(controller = new AbortController()): BrowserNetworkOptions {
  return { signal: controller.signal, issues: [], requestTimeoutMs: 1000 };
}
beforeEach(() => {
  fetch.mockReset();
  lookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('browser -> real netFetch -> dedicated research session', () => {
  it('returns a single guarded 302 hop intact without following or losing Set-Cookie', async () => {
    const headers = new Headers({ location: 'https://second.example/next' });
    headers.append('set-cookie', 'a=one; Path=/');
    headers.append('set-cookie', 'b=two; Path=/');
    fetch.mockResolvedValue(new Response(null, { status: 302, headers }));
    const response = await netFetch(
      'https://first.example/start',
      { credentials: 'omit' },
      { singleHop: true, guard: (url) => assertPublicHttpUrl(url, []) },
    );
    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: 'manual', credentials: 'omit' });
  });

  it('forwards exact binary bytes and THIS browser cookie, never the Electron jar', async () => {
    const bytes = Uint8Array.from([137, 80, 78, 71, 0, 255, 200, 128]);
    const headers = new Headers({
      'content-type': 'image/png',
      'content-encoding': 'gzip',
      'content-length': '8',
    });
    headers.append('set-cookie', 'first=1; Path=/');
    headers.append('set-cookie', 'second=2; Path=/');
    fetch.mockResolvedValue(new Response(bytes, { headers }));
    const route = routeFor('https://public.example/image', 'GET', {
      cookie: 'isolated=browser',
      'user-agent': 'OwnedChrome',
      host: 'public.example',
    });
    await fulfillResearchRoute(route.route, options());
    const init = fetch.mock.calls[0][1];
    expect(init.credentials).toBe('omit');
    expect(new Headers(init.headers).get('cookie')).toBe('isolated=browser');
    expect(new Headers(init.headers).get('user-agent')).toBe('OwnedChrome');
    expect(init.redirect).toBe('manual');
    const fulfilled = route.fulfill.mock.calls[0][0];
    expect(fulfilled.body).toEqual(Buffer.from(bytes));
    expect(fulfilled.headers['content-encoding']).toBeUndefined();
    expect(fulfilled.headers['set-cookie']).toBe('first=1; Path=/\nsecond=2; Path=/');
    expect(route.abort).not.toHaveBeenCalled();
  });

  it('guards the browser next redirect request before any sensitive fetch', async () => {
    fetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } }),
    );
    const first = routeFor('https://public.example/redirect'),
      next = routeFor('http://127.0.0.1/secret');
    const config = options();
    await fulfillResearchRoute(first.route, config);
    await fulfillResearchRoute(next.route, config);
    expect(first.fulfill.mock.calls[0][0].status).toBe(302);
    expect(next.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses unsupported protocols, ungranted POST and download responses', async () => {
    const config = options();
    for (const route of [
      routeFor('file:///C:/private'),
      routeFor('https://public.example/submit', 'POST'),
    ]) {
      await fulfillResearchRoute(route.route, config);
      expect(route.abort).toHaveBeenCalled();
    }
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValue(
      new Response('download', {
        headers: { 'content-disposition': 'attachment; filename=x.bin' },
      }),
    );
    const attachment = routeFor('https://public.example/file');
    await fulfillResearchRoute(attachment.route, config);
    expect(attachment.fulfill).not.toHaveBeenCalled();
    expect(attachment.abort).toHaveBeenCalled();
  });

  it('rejects single-hop opaque transport without automatic follow', async () => {
    fetch.mockResolvedValue({ status: 0, type: 'opaqueredirect', body: null });
    const route = routeFor('https://public.example/opaque');
    await fulfillResearchRoute(route.route, options());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(route.abort).toHaveBeenCalled();
  });

  it('cancels a stalled body AFTER headers, and never publishes late pixels', async () => {
    const cancelled = vi.fn();
    fetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1]));
          },
          cancel: cancelled,
        }),
      ),
    );
    const controller = new AbortController(),
      route = routeFor('https://public.example/hangs');
    const pending = fulfillResearchRoute(route.route, options(controller));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await pending;
    expect(cancelled).toHaveBeenCalled();
    expect(route.fulfill).not.toHaveBeenCalled();
    expect(route.abort).toHaveBeenCalled();
  });

  it('deadline covers late DNS guard, header wait and the complete body', async () => {
    vi.useFakeTimers();
    let resolveLookup!: (value: { address: string; family: number }[]) => void;
    lookup.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        }),
    );
    const route = routeFor('https://public.example/late');
    const pending = fulfillResearchRoute(route.route, { ...options(), requestTimeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(25);
    await pending;
    resolveLookup([{ address: '93.184.216.34', family: 4 }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(route.fulfill).not.toHaveBeenCalled();
    lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const cancelled = vi.fn();
    fetch.mockResolvedValue(new Response(new ReadableStream({ cancel: cancelled })));
    const stalled = routeFor('https://public.example/body');
    const bodyPending = fulfillResearchRoute(stalled.route, { ...options(), requestTimeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(25);
    await bodyPending;
    expect(cancelled).toHaveBeenCalled();
    expect(stalled.fulfill).not.toHaveBeenCalled();
  });

  it('enforces streaming byte cap and keeps normal existing netFetch follow behavior', async () => {
    fetch.mockResolvedValue(new Response(Uint8Array.from([0, 1, 2, 3])));
    const route = routeFor('https://public.example/large');
    await fulfillResearchRoute(route.route, { ...options(), maxResponseBytes: 2 });
    expect(route.abort).toHaveBeenCalled();
    expect(route.fulfill).not.toHaveBeenCalled();
    fetch.mockResolvedValue(new Response('old consumer'));
    await netFetch('https://public.example/old');
    expect(fetch.mock.lastCall![1].redirect).toBe('follow');
  });
});
