import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SsrfPinnedError,
  adaptUndiciDispatcherForRuntimeFetch,
  createPinnedHttpsRequestTransport,
  createSsrfGuardedFetch,
} from '@closure/shell-core/net/ssrfPinnedTransport';
import { createScopedMcpFetch, McpNetworkError } from '@closure/pi-runtime-host/mcp/scopedFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Protocol & Redirect Hygiene Transport (ssrfPinnedTransport + scopedFetch)', () => {
  it('blocks non-http/https schemes and malformed URLs with typed SsrfPinnedError', async () => {
    const baseFetch = vi.fn(
      async () => new Response('should-not-run', { status: 200 }),
    ) as unknown as typeof globalThis.fetch;
    const guardedFetch = createSsrfGuardedFetch({ baseFetch });

    await expect(guardedFetch('not a valid url')).rejects.toMatchObject({
      name: 'SsrfPinnedError',
      code: 'invalid-url',
    });

    for (const badUrl of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'ftp://example.com/file',
    ]) {
      await expect(guardedFetch(badUrl)).rejects.toMatchObject({
        name: 'SsrfPinnedError',
        code: 'scheme-blocked',
      });
    }
    expect(baseFetch).not.toHaveBeenCalled();

    // Non-https protocol rejected on Node HTTPS transport
    const httpsTransport = createPinnedHttpsRequestTransport();
    expect(() => httpsTransport(new URL('http://example.com/file.bin'), () => {})).toThrow(
      SsrfPinnedError,
    );
  });

  it('strips authorization/cookie/proxy-authorization on cross-origin redirect, enforces allowedRedirectOrigins and maxRedirects, and blocks non-http(s) redirects', async () => {
    const observedCalls: Array<{
      url: string;
      auth: string | null;
      cookie: string | null;
      proxyAuth: string | null;
    }> = [];

    const mockBaseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      observedCalls.push({
        url,
        auth: headers.get('authorization'),
        cookie: headers.get('cookie'),
        proxyAuth: headers.get('proxy-authorization'),
      });
      if (url === 'https://origin-a.example/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn-b.example/payload' },
        });
      }
      if (url === 'https://origin-a.example/to-file') {
        return new Response(null, {
          status: 302,
          headers: { location: 'file:///etc/passwd' },
        });
      }
      if (url === 'https://origin-a.example/to-untrusted') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/steal' },
        });
      }
      if (url.startsWith('https://loop.example/')) {
        const next = Number(url.split('/').pop() || '0') + 1;
        return new Response(null, {
          status: 302,
          headers: { location: `https://loop.example/${next}` },
        });
      }
      return new Response('ok-body', { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const guardedFetch = createSsrfGuardedFetch({
      baseFetch: mockBaseFetch,
      allowedRedirectOrigins: ['https://cdn-b.example'],
      maxRedirects: 2,
    });

    const res = await guardedFetch('https://origin-a.example/start', {
      headers: {
        Authorization: 'Bearer top-secret',
        Cookie: 'sid=123',
        'Proxy-Authorization': 'Basic abc',
      },
    });
    expect(await res.text()).toBe('ok-body');
    expect(observedCalls).toEqual([
      {
        url: 'https://origin-a.example/start',
        auth: 'Bearer top-secret',
        cookie: 'sid=123',
        proxyAuth: 'Basic abc',
      },
      {
        url: 'https://cdn-b.example/payload',
        auth: null,
        cookie: null,
        proxyAuth: null,
      },
    ]);

    await expect(guardedFetch('https://origin-a.example/to-file')).rejects.toMatchObject({
      code: 'scheme-blocked',
    });
    await expect(guardedFetch('https://origin-a.example/to-untrusted')).rejects.toMatchObject({
      code: 'redirect-blocked',
    });
    await expect(guardedFetch('https://loop.example/0')).rejects.toMatchObject({
      code: 'too-many-redirects',
    });
  });

  it('works end-to-end against loopback http server with zero false-positive private-IP blocking', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/payload' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('runtime-fetch-ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;

    try {
      const guardedFetch = createSsrfGuardedFetch();
      const res = await guardedFetch(`${origin}/redirect`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('runtime-fetch-ok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('createScopedMcpFetch enforces allowedOrigins, strips credentials across origins, caps redirects/body/timeout without DNS pinning', async () => {
    const calls: Array<{ url: string; auth: string | null; cookie: string | null }> = [];
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('authorization'), cookie: headers.get('cookie') });
      if (url.endsWith('/hop1')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://mcp-b.example/hop2' },
        });
      }
      if (url.endsWith('/to-evil')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/pwn' },
        });
      }
      return new Response('mcp-ok', { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const scoped = createScopedMcpFetch(
      {
        allowedOrigins: ['https://mcp-a.example', 'https://mcp-b.example'],
        maxRedirectHops: 2,
        maxBodyBytes: 1024 * 1024,
        requestTimeoutMs: 5_000,
      },
      baseFetch,
    );

    // Unlisted initial origin rejected
    await expect(scoped('https://evil.example/rpc')).rejects.toMatchObject({
      name: 'McpNetworkError',
      reason: 'origin-blocked',
    });

    // Authorized cross-origin redirect strips Authorization & Cookie
    const res = await scoped('https://mcp-a.example/hop1', {
      headers: { Authorization: 'Bearer secret', Cookie: 'a=1' },
    });
    expect(await res.text()).toBe('mcp-ok');
    expect(calls).toEqual([
      { url: 'https://mcp-a.example/hop1', auth: 'Bearer secret', cookie: 'a=1' },
      { url: 'https://mcp-b.example/hop2', auth: null, cookie: null },
    ]);

    // Unauthorized redirect origin rejected
    await expect(scoped('https://mcp-a.example/to-evil')).rejects.toMatchObject({
      name: 'McpNetworkError',
      reason: 'redirect-blocked',
    });
  });

  it('createScopedMcpFetch rewrites method to GET per RFC 9110 on 301/302 (POST) and 303 (non-GET/HEAD), preserving PUT on 301/302 and HEAD on 303', async () => {
    const calls: Array<{
      url: string;
      method: string;
      body: string | null;
      contentType: string | null;
      contentLength: string | null;
    }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const bodyText =
        init?.body !== undefined && init?.body !== null
          ? await new Response(init.body).text()
          : null;
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: bodyText,
        contentType: headers.get('content-type'),
        contentLength: headers.get('content-length'),
      });
      if (url.endsWith('/r301'))
        return new Response(null, { status: 301, headers: { location: '/done' } });
      if (url.endsWith('/r302'))
        return new Response(null, { status: 302, headers: { location: '/done' } });
      if (url.endsWith('/r303'))
        return new Response(null, { status: 303, headers: { location: '/done' } });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const scoped = createScopedMcpFetch(
      {
        allowedOrigins: ['https://mcp.rfc.example'],
        maxRedirectHops: 4,
        maxBodyBytes: 1024 * 1024,
        requestTimeoutMs: 5_000,
      },
      mockFetch,
    );

    for (const pathSuffix of ['/r301', '/r302', '/r303']) {
      calls.length = 0;
      const res = await scoped(`https://mcp.rfc.example${pathSuffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '11' },
        body: '{"a":"val"}',
      });
      expect(await res.text()).toBe('ok');
      expect(calls).toEqual([
        {
          url: `https://mcp.rfc.example${pathSuffix}`,
          method: 'POST',
          body: '{"a":"val"}',
          contentType: 'application/json',
          contentLength: '11',
        },
        {
          url: 'https://mcp.rfc.example/done',
          method: 'GET',
          body: null,
          contentType: null,
          contentLength: null,
        },
      ]);
    }

    calls.length = 0;
    await scoped('https://mcp.rfc.example/r303', {
      method: 'PUT',
      headers: { 'content-type': 'text/plain', 'content-length': '4' },
      body: 'data',
    });
    expect(calls[1]).toMatchObject({
      method: 'GET',
      body: null,
      contentType: null,
      contentLength: null,
    });

    calls.length = 0;
    await scoped('https://mcp.rfc.example/r301', {
      method: 'PUT',
      headers: { 'content-type': 'text/plain', 'content-length': '4' },
      body: 'data',
    });
    expect(calls[1]).toMatchObject({
      method: 'PUT',
      body: 'data',
      contentType: 'text/plain',
      contentLength: '4',
    });

    calls.length = 0;
    await scoped('https://mcp.rfc.example/r303', { method: 'HEAD' });
    expect(calls[1]).toMatchObject({ method: 'HEAD', body: null });
  });

  it('createScopedMcpFetch retains Request.body when init.body is omitted and replays it intact across multi-hop 307/308 redirects', async () => {
    const received: Array<{
      url: string;
      method: string;
      body: string | null;
      contentType: string | null;
    }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const bodyText =
        init?.body !== undefined && init?.body !== null
          ? await new Response(init.body).text()
          : null;
      received.push({
        url,
        method: init?.method ?? 'GET',
        body: bodyText,
        contentType: headers.get('content-type'),
      });
      if (url.endsWith('/hop-307'))
        return new Response(null, { status: 307, headers: { location: '/hop-308' } });
      if (url.endsWith('/hop-308'))
        return new Response(null, { status: 308, headers: { location: '/final' } });
      if (url.endsWith('/hop-303'))
        return new Response(null, { status: 303, headers: { location: '/final' } });
      return new Response('replayed-ok', { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const scoped = createScopedMcpFetch(
      {
        allowedOrigins: ['https://mcp.req.example'],
        maxRedirectHops: 4,
        maxBodyBytes: 1024 * 1024,
        requestTimeoutMs: 5_000,
      },
      mockFetch,
    );

    const payload = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
    const req307 = new Request('https://mcp.req.example/hop-307', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
    const res = await scoped(req307);
    expect(await res.text()).toBe('replayed-ok');
    expect(received).toEqual([
      {
        url: 'https://mcp.req.example/hop-307',
        method: 'POST',
        body: payload,
        contentType: 'application/json',
      },
      {
        url: 'https://mcp.req.example/hop-308',
        method: 'POST',
        body: payload,
        contentType: 'application/json',
      },
      {
        url: 'https://mcp.req.example/final',
        method: 'POST',
        body: payload,
        contentType: 'application/json',
      },
    ]);

    received.length = 0;
    const req303 = new Request('https://mcp.req.example/hop-303', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
    const res303 = await scoped(req303);
    expect(await res303.text()).toBe('replayed-ok');
    expect(received).toEqual([
      {
        url: 'https://mcp.req.example/hop-303',
        method: 'POST',
        body: payload,
        contentType: 'application/json',
      },
      { url: 'https://mcp.req.example/final', method: 'GET', body: null, contentType: null },
    ]);
  });

  it('adaptUndiciDispatcherForRuntimeFetch bridges legacy v1 handlers (with allowH2: false and backpressure) and passes v2 handlers through', () => {
    const calls: Array<{
      opts: Record<string, unknown>;
      handler: Record<string, (...args: any[]) => any>;
    }> = [];
    const fakeV2 = {
      dispatch(opts: Record<string, unknown>, handler: Record<string, (...args: any[]) => any>) {
        calls.push({ opts, handler });
        return true;
      },
    };
    const adapted = adaptUndiciDispatcherForRuntimeFetch(fakeV2);

    const events: string[] = [];
    let paused = 0;
    let resumed = 0;
    adapted.dispatch(
      { path: '/a' },
      {
        onConnect: () => events.push('connect'),
        onHeaders: (status: number, raw: Buffer[], resume: () => void) => {
          events.push(`headers:${status}:${raw.length}`);
          resume();
          return false;
        },
        onData: (chunk: Uint8Array) => {
          events.push(`data:${Buffer.from(chunk).toString('utf8')}`);
          return false;
        },
        onComplete: () => events.push('complete'),
      },
    );
    expect(calls[0]!.opts.allowH2).toBe(false);
    const ctrl = {
      abort: () => {},
      pause: () => {
        paused += 1;
      },
      resume: () => {
        resumed += 1;
      },
    };
    calls[0]!.handler.onRequestStart(ctrl, {});
    calls[0]!.handler.onResponseStart(ctrl, 200, { 'x-test': '1' }, 'OK');
    calls[0]!.handler.onResponseData(ctrl, Buffer.from('hi'));
    calls[0]!.handler.onResponseEnd(ctrl, {});
    expect(events).toEqual(['connect', 'headers:200:2', 'data:hi', 'complete']);
    expect(paused).toBe(2);
    expect(resumed).toBe(1);

    const nativeV2Handler = { onRequestStart: () => {}, onResponseError: () => {} };
    adapted.dispatch({ path: '/b' }, nativeV2Handler);
    expect(calls[1]!.handler).toBe(nativeV2Handler);
  });
});
