import { describe, expect, it, vi } from 'vitest';
import {
  AuthProxyError,
  createAuthProxyAwareFetch,
  isAuthLoopbackHost,
  resolveAuthProxy,
  sanitizeAuthUrlForLog,
} from '@closure/pi-runtime-host/auth/authProxyFetch';

describe('authProxyFetch unified controlled proxy factory', () => {
  it('enforces strict priority: app explicit > OS system proxy > env HTTPS_PROXY/ALL_PROXY', async () => {
    const target = 'https://oauth2.googleapis.com/token';

    // 1. App explicit custom proxy beats Electron, macOS, Linux, and env.
    const appCustom = await resolveAuthProxy(target, {
      platform: 'linux',
      readAppProxyConfig: () => ({ proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890' }),
      resolveElectronProxy: async () => 'PROXY 127.0.0.1:9999',
      resolveLinuxProxy: async () => 'http://127.0.0.1:8888',
      env: { HTTPS_PROXY: 'http://127.0.0.1:7777' },
    });
    expect(appCustom).toEqual({
      mode: 'proxy',
      proxyUrl: 'http://127.0.0.1:7890',
      source: 'app-custom',
    });

    // 2. App explicit 'off' forces direct even when OS proxy and env proxy are set.
    const appOff = await resolveAuthProxy(target, {
      platform: 'darwin',
      readAppProxyConfig: () => ({ proxyMode: 'off' }),
      resolveElectronProxy: async () => 'PROXY 127.0.0.1:9999',
      resolveMacosProxy: async () => ({ url: 'http://127.0.0.1:8888' }),
      env: { HTTPS_PROXY: 'http://127.0.0.1:7777' },
    });
    expect(appOff).toEqual({ mode: 'direct', source: 'app-off' });

    // 3. OS system proxy (Electron session) beats env when app mode is 'system'.
    const electronSys = await resolveAuthProxy(target, {
      platform: 'win32',
      readAppProxyConfig: () => ({ proxyMode: 'system' }),
      resolveElectronProxy: async () => 'PROXY 127.0.0.1:9090; DIRECT',
      env: { HTTPS_PROXY: 'http://127.0.0.1:7777' },
    });
    expect(electronSys).toEqual({
      mode: 'system-fetch',
      proxyUrl: 'http://127.0.0.1:9090',
      source: 'electron-session',
    });

    // 4. macOS system proxy (scutil) beats env when Electron returns DIRECT/undefined.
    const macosSys = await resolveAuthProxy(target, {
      platform: 'darwin',
      readAppProxyConfig: () => ({ proxyMode: 'system' }),
      resolveElectronProxy: async () => 'DIRECT',
      resolveMacosProxy: async () => ({ url: 'http://127.0.0.1:6152' }),
      env: { HTTPS_PROXY: 'http://127.0.0.1:7777' },
    });
    expect(macosSys).toEqual({
      mode: 'proxy',
      proxyUrl: 'http://127.0.0.1:6152',
      source: 'macos-system',
    });

    // 5. Linux system proxy beats env when Electron is unavailable.
    const linuxSys = await resolveAuthProxy(target, {
      platform: 'linux',
      readAppProxyConfig: () => ({ proxyMode: 'system' }),
      resolveElectronProxy: async () => undefined,
      resolveLinuxProxy: async () => 'http://127.0.0.1:10809',
      env: { HTTPS_PROXY: 'http://127.0.0.1:7777' },
    });
    expect(linuxSys).toEqual({
      mode: 'proxy',
      proxyUrl: 'http://127.0.0.1:10809',
      source: 'linux-system',
    });

    // 6. Env HTTPS_PROXY / ALL_PROXY used when OS proxy is absent or DIRECT.
    const fromHttpsEnv = await resolveAuthProxy(target, {
      platform: 'linux',
      readAppProxyConfig: () => ({ proxyMode: 'system' }),
      resolveElectronProxy: async () => 'DIRECT',
      resolveLinuxProxy: async () => undefined,
      env: { HTTPS_PROXY: 'http://127.0.0.1:7891', ALL_PROXY: 'socks5://127.0.0.1:1080' },
    });
    expect(fromHttpsEnv).toEqual({
      mode: 'proxy',
      proxyUrl: 'http://127.0.0.1:7891',
      source: 'env',
    });

    const fromAllEnv = await resolveAuthProxy(target, {
      platform: 'linux',
      readAppProxyConfig: () => ({ proxyMode: 'system' }),
      resolveElectronProxy: async () => undefined,
      resolveLinuxProxy: async () => undefined,
      env: { ALL_PROXY: 'socks5://127.0.0.1:1080' },
    });
    expect(fromAllEnv).toEqual({
      mode: 'proxy',
      proxyUrl: 'socks5://127.0.0.1:1080',
      source: 'env',
    });

    // 7. Full-protocol custom support: socks4/4a/5/5h, per_protocol, and PAC
    expect(
      await resolveAuthProxy(target, {
        readAppProxyConfig: () => ({ proxyMode: 'custom', proxyUrl: 'socks4a://127.0.0.1:1080' }),
      }),
    ).toEqual({ mode: 'proxy', proxyUrl: 'socks4a://127.0.0.1:1080', source: 'app-custom' });

    expect(
      await resolveAuthProxy(target, {
        readAppProxyConfig: () => ({
          proxyMode: 'custom',
          proxyProtocolMode: 'per_protocol',
          proxyHttpUrl: 'http://127.0.0.1:7890',
          proxyHttpsUrl: 'socks5h://127.0.0.1:1081',
        }),
      }),
    ).toEqual({ mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:1081', source: 'app-custom' });

    expect(
      await resolveAuthProxy(target, {
        readAppProxyConfig: () => ({
          proxyMode: 'pac',
          proxyPacUrl: 'https://corp.example/proxy.pac',
        }),
      }),
    ).toEqual({ mode: 'system-fetch', source: 'app-pac' });
  });

  it('always excludes loopback (127.0.0.1, localhost, ::1) and strictly honors NO_PROXY', async () => {
    expect(isAuthLoopbackHost('127.0.0.1')).toBe(true);
    expect(isAuthLoopbackHost('localhost')).toBe(true);
    expect(isAuthLoopbackHost('::1')).toBe(true);
    expect(isAuthLoopbackHost('[::1]')).toBe(true);
    expect(isAuthLoopbackHost('oauth2.googleapis.com')).toBe(false);

    for (const loopbackUrl of [
      'https://127.0.0.1:8443/callback',
      'https://localhost:8443/callback',
      'https://[::1]:8443/callback',
    ]) {
      const res = await resolveAuthProxy(loopbackUrl, {
        readAppProxyConfig: () => ({ proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890' }),
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
        resolveProxy: () => 'http://127.0.0.1:7890',
      });
      expect(res).toEqual({ mode: 'direct', source: 'loopback-bypass' });
    }

    // NO_PROXY respected for env proxy, Linux system proxy, and app custom proxy.
    const envBypass = await resolveAuthProxy('https://oauth2.googleapis.com/token', {
      platform: 'linux',
      readAppProxyConfig: () => ({ proxyMode: 'system' }),
      resolveLinuxProxy: async () => 'http://127.0.0.1:7890',
      env: {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: '127.0.0.1,localhost,::1,.googleapis.com',
      },
    });
    expect(envBypass).toEqual({ mode: 'direct', source: 'no-proxy' });

    const appBypass = await resolveAuthProxy('https://auth.openai.com/api/accounts/oauth/token', {
      readAppProxyConfig: () => ({
        proxyMode: 'custom',
        proxyUrl: 'http://127.0.0.1:7890',
        proxyBypass: '*.openai.com',
      }),
      env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
    });
    expect(appBypass).toEqual({ mode: 'direct', source: 'no-proxy' });
  });

  it('attaches undici ProxyAgent dispatcher for HTTP/HTTPS proxies and preserves redirect/signal/timeout', async () => {
    const receivedInits: Array<RequestInit & { dispatcher?: unknown }> = [];
    const baseFetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      receivedInits.push((init ?? {}) as RequestInit & { dispatcher?: unknown });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const proxiedFetch = createAuthProxyAwareFetch({
      baseFetch,
      resolveProxy: async () => 'http://127.0.0.1:7890',
      timeoutMs: 15_000,
    });

    const controller = new AbortController();
    const res = await proxiedFetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token',
    });
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(receivedInits[0]?.method).toBe('POST');
    expect(receivedInits[0]?.redirect).toBe('error');
    expect(receivedInits[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(receivedInits[0]?.dispatcher).toBeDefined();

    // Direct loopback request omits proxy dispatcher.
    await proxiedFetch('https://127.0.0.1:8443/token', { method: 'POST', redirect: 'error' });
    expect(receivedInits[1]?.dispatcher).toBeUndefined();
    expect(receivedInits[1]?.redirect).toBe('error');
  });

  it('rejects non-HTTPS or credential-bearing URLs and scrubs upstream secrets from errors', async () => {
    const baseFetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error(
        'ECONNREFUSED proxy=http://secret-user:secret-pass@corp.proxy:8080 Bearer sk-or-v1-leaked-secret',
      );
    });

    const authFetch = createAuthProxyAwareFetch({
      baseFetch,
      resolveProxy: async () => undefined,
    });

    await expect(authFetch('http://oauth2.googleapis.com/token')).rejects.toMatchObject({
      name: 'AuthProxyError',
      code: 'insecure-protocol',
    });
    await expect(authFetch('file:///etc/passwd')).rejects.toMatchObject({
      name: 'AuthProxyError',
      code: 'insecure-protocol',
    });
    await expect(authFetch('https://user:pass@oauth2.googleapis.com/token')).rejects.toMatchObject({
      name: 'AuthProxyError',
      code: 'invalid-url',
    });
    expect(baseFetch).not.toHaveBeenCalled();

    const err = await authFetch('https://openrouter.ai/api/v1/auth/keys', {
      method: 'POST',
      redirect: 'error',
    }).catch((value) => value);

    expect(err).toBeInstanceOf(AuthProxyError);
    expect((err as AuthProxyError).code).toBe('network-failed');
    expect(err.message).not.toContain('secret-pass');
    expect(err.message).not.toContain('sk-or-v1-leaked-secret');
    expect(err).not.toHaveProperty('cause');

    // Sanitized URL helper strips query/hash/userinfo.
    expect(sanitizeAuthUrlForLog('https://openrouter.ai/auth?code_challenge=abc#frag')).toBe(
      'https://openrouter.ai/auth',
    );
  });

  it('preserves caller AbortError and TimeoutError without masking them as network-failed', async () => {
    let fetchEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      fetchEntered = resolve;
    });
    const baseFetch = vi.fn<typeof globalThis.fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          fetchEntered();
          if (init?.signal?.aborted) {
            reject(init.signal.reason ?? new DOMException('aborted', 'AbortError'));
            return;
          }
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        }),
    );

    const authFetch = createAuthProxyAwareFetch({
      baseFetch,
      resolveProxy: async () => undefined,
    });

    const controller = new AbortController();
    const pending = authFetch('https://oauth2.googleapis.com/token', {
      signal: controller.signal,
    });
    await entered;
    controller.abort(new DOMException('user-cancelled', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    const timedFetch = createAuthProxyAwareFetch({
      baseFetch,
      resolveProxy: async () => undefined,
      timeoutMs: 30,
    });
    await expect(timedFetch('https://oauth2.googleapis.com/token')).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });

  it('routes electron-session proxy hits through systemFetch when available', async () => {
    const systemFetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const authFetch = createAuthProxyAwareFetch({
      systemFetch,
      readAppProxyConfig: () => ({ proxyMode: 'system' }),
      resolveElectronProxy: async () => 'PROXY 127.0.0.1:7890',
    });

    const res = await authFetch('https://api.openai.com/v1/models', { redirect: 'error' });
    expect(res.status).toBe(200);
    expect(systemFetch).toHaveBeenCalledTimes(1);
    expect(systemFetch.mock.calls[0]?.[1]?.redirect).toBe('error');
  });

  it('bypasses systemFetch completely and dispatches via globalThis.fetch for app-off, no-proxy, and loopback-bypass', async () => {
    const systemFetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error('systemFetch must never be called on explicit direct bypass');
    });
    const directCalls: Array<{ url: string; dispatcher?: unknown }> = [];
    const globalFetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      directCalls.push({
        url: String(input),
        dispatcher: (init as { dispatcher?: unknown } | undefined)?.dispatcher,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', globalFetchMock);

    try {
      // 1. app-off bypass
      const appOffFetch = createAuthProxyAwareFetch({
        systemFetch,
        readAppProxyConfig: () => ({ proxyMode: 'off' }),
        resolveElectronProxy: async () => 'PROXY 127.0.0.1:7890',
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      });
      await appOffFetch('https://oauth2.googleapis.com/token', { redirect: 'error' });

      // 2. no-proxy bypass
      const noProxyFetch = createAuthProxyAwareFetch({
        systemFetch,
        platform: 'linux',
        readAppProxyConfig: () => ({ proxyMode: 'system' }),
        resolveElectronProxy: async () => undefined,
        resolveLinuxProxy: async () => 'http://127.0.0.1:7890',
        env: {
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          NO_PROXY: '.openai.com',
        },
      });
      await noProxyFetch('https://auth.openai.com/api/accounts/oauth/token', { redirect: 'error' });

      // 3. loopback-bypass
      const loopbackFetch = createAuthProxyAwareFetch({
        systemFetch,
        readAppProxyConfig: () => ({ proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890' }),
        resolveElectronProxy: async () => 'PROXY 127.0.0.1:7890',
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      });
      await loopbackFetch('https://127.0.0.1:8443/token', { redirect: 'error' });
      await loopbackFetch('https://localhost:8443/token', { redirect: 'error' });
      await loopbackFetch('https://[::1]:8443/token', { redirect: 'error' });

      expect(systemFetch).not.toHaveBeenCalled();
      expect(globalFetchMock).toHaveBeenCalledTimes(5);
      expect(directCalls.every((entry) => entry.dispatcher === undefined)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
