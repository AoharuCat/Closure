import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent as RawUndiciAgent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import {
  adaptUndiciDispatcherForRuntimeFetch,
  createLifoKeepAliveAgent,
  getInsecureDispatcher,
  getUnifiedKeepAliveDispatcher,
  resolveProxyDispatcherForUrl,
  setProtocolFetch,
  setProtocolHttpProxyResolver,
} from '../src/index';
import { getJson, postJson } from '../src/http';

describe('undici v8 -> Node 24/Electron built-in undici v7 runtime fetch compatibility', () => {
  afterEach(() => {
    setProtocolFetch(undefined);
    setProtocolHttpProxyResolver(undefined);
  });

  it('adaptUndiciDispatcherForRuntimeFetch is idempotent, preserves close/destroy/asyncDispose, bridges v1, and passes v2 through', async () => {
    const raw = new RawUndiciAgent({ keepAliveTimeout: 2_000, keepAliveMaxTimeout: 2_000 });
    const adaptedOnce = adaptUndiciDispatcherForRuntimeFetch(raw);
    const adaptedSameRaw = adaptUndiciDispatcherForRuntimeFetch(raw);
    const adaptedTwice = adaptUndiciDispatcherForRuntimeFetch(adaptedOnce);
    expect(adaptedSameRaw).toBe(adaptedOnce);
    expect(adaptedTwice).toBe(adaptedOnce);
    expect(typeof adaptedOnce.close).toBe('function');
    expect(typeof adaptedOnce.destroy).toBe('function');
    expect(typeof (adaptedOnce as unknown as Record<symbol, unknown>)[Symbol.asyncDispose]).toBe(
      typeof (raw as unknown as Record<symbol, unknown>)[Symbol.asyncDispose],
    );
    await adaptedOnce.close();

    // Preserves and binds [Symbol.asyncDispose] on class instances with private fields
    class PrivateFieldDisposableDispatcher {
      #disposed = false;
      dispatch() {
        return true;
      }
      async [Symbol.asyncDispose]() {
        this.#disposed = true;
      }
      get disposed() {
        return this.#disposed;
      }
    }
    const disposableDispatcher = new PrivateFieldDisposableDispatcher();
    const adaptedDisposable = adaptUndiciDispatcherForRuntimeFetch(disposableDispatcher);
    await adaptedDisposable[Symbol.asyncDispose]();
    expect(adaptedDisposable.disposed).toBe(true);
    expect(disposableDispatcher.disposed).toBe(true);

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
    const wrappedFake = adaptUndiciDispatcherForRuntimeFetch(fakeV2);
    const nativeV2Handler = { onRequestStart: () => {}, onResponseError: () => {} };
    wrappedFake.dispatch({ path: '/v2' }, nativeV2Handler);
    expect(calls[0]!.handler).toBe(nativeV2Handler);

    const events: string[] = [];
    let observedHeaderVal = '';
    wrappedFake.dispatch(
      { path: '/v1' },
      {
        onConnect: () => events.push('connect'),
        onHeaders: (status: number, rawHeaders: Buffer[]) => {
          events.push(`headers:${status}:${rawHeaders.length}`);
          observedHeaderVal = rawHeaders[1]!.toString('latin1');
          return true;
        },
        onData: (chunk: Uint8Array) => {
          events.push(`data:${Buffer.from(chunk).toString('utf8')}`);
          return true;
        },
        onComplete: () => events.push('complete'),
      },
    );
    expect(calls[1]!.opts.allowH2).toBe(false);
    const ctrl = { abort: () => {}, pause: () => {}, resume: () => {} };
    calls[1]!.handler.onRequestStart(ctrl, {});
    calls[1]!.handler.onResponseStart(ctrl, 200, { 'x-a': 'caf\u00e9' }, 'OK');
    calls[1]!.handler.onResponseData(ctrl, Buffer.from('ok'));
    calls[1]!.handler.onResponseEnd(ctrl, {});
    expect(events).toEqual(['connect', 'headers:200:2', 'data:ok', 'complete']);
    expect(observedHeaderVal).toBe('caf\u00e9');
  });

  it('works with real un-mocked globalThis.fetch for createLifoKeepAliveAgent, getUnifiedKeepAliveDispatcher, getInsecureDispatcher, and applyDispatcher(raw Agent)', async () => {
    const server = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path: req.url, method: req.method, echoed: body || null }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const lifo = createLifoKeepAliveAgent({ freeSocketTimeoutMs: 2_000 });
    const rawAgent = new RawUndiciAgent({ keepAliveTimeout: 2_000, keepAliveMaxTimeout: 2_000 });
    try {
      // 1. createLifoKeepAliveAgent directly with real globalThis.fetch
      const r1 = await globalThis.fetch(`${baseUrl}/lifo`, {
        dispatcher: lifo,
      } as RequestInit);
      expect(r1.status).toBe(200);
      expect(await r1.json()).toMatchObject({ path: '/lifo', method: 'GET' });

      // 2. getUnifiedKeepAliveDispatcher directly with real globalThis.fetch
      const r2 = await globalThis.fetch(`${baseUrl}/unified`, {
        dispatcher: getUnifiedKeepAliveDispatcher(false),
      } as RequestInit);
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ path: '/unified', method: 'GET' });

      // 3. getInsecureDispatcher via http.ts postJson
      const r3 = await postJson<{ path: string; method: string; echoed: string }>({
        url: `${baseUrl}/insecure`,
        body: { hello: 'world' },
        dispatcher: getInsecureDispatcher(),
      });
      expect(r3).toMatchObject({ path: '/insecure', method: 'POST', echoed: '{"hello":"world"}' });

      // 4. Unadapted raw undici@8 Agent passed into http.ts getJson -> adapted by applyDispatcher
      const r4 = await getJson<{ path: string; method: string }>({
        url: `${baseUrl}/raw-adapted`,
        dispatcher: rawAgent,
      });
      expect(r4).toMatchObject({ path: '/raw-adapted', method: 'GET' });
    } finally {
      await lifo.close().catch(() => {});
      await rawAgent.close().catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('works with real un-mocked globalThis.fetch through ProxyAgent resolved by resolveProxyDispatcherForUrl', async () => {
    const targetServer = createHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ proxiedOk: true, url: req.url }));
    });
    const proxyHits: string[] = [];
    const proxyServer = createHttpServer((clientReq, clientRes) => {
      proxyHits.push(clientReq.url ?? '');
      const targetUrl = new URL(clientReq.url!);
      const upstream = httpRequest(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port,
          path: targetUrl.pathname + targetUrl.search,
          method: clientReq.method,
          headers: clientReq.headers,
        },
        (upRes) => {
          clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(clientRes);
        },
      );
      clientReq.pipe(upstream);
    });

    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    const targetPort = (targetServer.address() as AddressInfo).port;
    const proxyPort = (proxyServer.address() as AddressInfo).port;
    const targetUrl = `http://127.0.0.1:${targetPort}/via-proxy`;

    const proxyAgent = resolveProxyDispatcherForUrl(targetUrl, {
      env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
    });
    expect(proxyAgent).toBeDefined();

    try {
      const res = await getJson<{ proxiedOk: boolean; url: string }>({
        url: targetUrl,
        dispatcher: proxyAgent,
      });
      expect(res).toEqual({ proxiedOk: true, url: '/via-proxy' });
      expect(proxyHits).toEqual([targetUrl]);
    } finally {
      await proxyAgent?.close().catch(() => {});
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    }
  });
});
