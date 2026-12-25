import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getInsecureDispatcher, resolveEffectiveDispatcherForUrl } from '@closure/model-protocols';
import {
  applyAppProxy,
  attachAppProxyLoginHandler,
  detectSystemProxy,
  disposeAppProxyManager,
  getActiveAppProxyState,
  resolveHttpProxyAuthForChallenge,
  testProxyConnection,
  type ElectronSessionProxyLike,
} from '@closure/shell-core/net/appProxyManager';
import { resolveYtDlpProcessEnv } from '../../main/research/media/publicVideoIngest';

describe('appProxyManager global proxy orchestration, 407 auth, SOCKS5 bridge, and isolated probe', () => {
  afterEach(async () => {
    await disposeAppProxyManager();
    vi.restoreAllMocks();
  });

  it('applies normalized proxy config simultaneously to defaultSession and researchSession', async () => {
    const defaultSetProxy = vi.fn(async () => undefined);
    const researchSetProxy = vi.fn(async () => undefined);
    const defaultSession: ElectronSessionProxyLike = { setProxy: defaultSetProxy };
    const researchSession: ElectronSessionProxyLike = { setProxy: researchSetProxy };

    await applyAppProxy(
      {
        proxyMode: 'custom',
        proxyUrl: 'socks5h://127.0.0.1:1080',
        proxyBypass: '*.internal.test',
      },
      { defaultSession, researchSession },
    );

    const expectedConfig = {
      mode: 'fixed_servers',
      proxyRules: 'socks5://127.0.0.1:1080',
      proxyBypassRules: 'localhost,127.0.0.1,::1,*.internal.test',
    };
    expect(defaultSetProxy).toHaveBeenCalledExactlyOnceWith(expectedConfig);
    expect(researchSetProxy).toHaveBeenCalledExactlyOnceWith(expectedConfig);
  });

  it('spawns and tears down local SOCKS5 auth bridge on authenticated SOCKS5 and mode switch', async () => {
    const closeBridge = vi.fn(async () => undefined);
    const createSocks5Bridge = vi.fn(async () => ({
      localHost: '127.0.0.1' as const,
      localPort: 51234,
      localProxyUrl: 'socks5://127.0.0.1:51234',
      upstreamKey: 'socks5://proxy.corp:1080',
      close: closeBridge,
    }));
    const defaultSetProxy = vi.fn(async () => undefined);
    const researchSetProxy = vi.fn(async () => undefined);

    await applyAppProxy(
      {
        proxyMode: 'custom',
        proxyUrl: 'socks5h://proxy.corp:1080',
        proxyUsername: 'alice',
      },
      {
        password: 'secret-socks-password',
        defaultSession: { setProxy: defaultSetProxy },
        researchSession: { setProxy: researchSetProxy },
        createSocks5Bridge,
      },
    );

    expect(createSocks5Bridge).toHaveBeenCalledOnce();
    expect(defaultSetProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'fixed_servers',
        proxyRules: 'socks5://127.0.0.1:51234',
      }),
    );
    expect(getActiveAppProxyState().activeBridgeCount).toBe(1);

    // Switching to direct (`off`) must close the previous bridge cleanly.
    await applyAppProxy(
      { proxyMode: 'off' },
      {
        defaultSession: { setProxy: defaultSetProxy },
        researchSession: { setProxy: researchSetProxy },
      },
    );
    expect(closeBridge).toHaveBeenCalledOnce();
    expect(getActiveAppProxyState().activeBridgeCount).toBe(0);
    expect(defaultSetProxy).toHaveBeenLastCalledWith({ mode: 'direct' });
    expect(researchSetProxy).toHaveBeenLastCalledWith({ mode: 'direct' });
  });

  it('matches HTTP/HTTPS 407 login strictly on isProxy && host:port and caps retries to 1 per request', async () => {
    await applyAppProxy(
      {
        proxyMode: 'custom',
        proxyUrl: 'http://corp-proxy.example:8080',
        proxyUsername: 'corp-user',
      },
      {
        password: 'corp-password',
        defaultSession: { setProxy: vi.fn(async () => undefined) },
        researchSession: { setProxy: vi.fn(async () => undefined) },
      },
    );

    // Exact match succeeds
    expect(
      resolveHttpProxyAuthForChallenge({ isProxy: true, host: 'CORP-PROXY.EXAMPLE', port: 8080 }),
    ).toEqual({ username: 'corp-user', password: 'corp-password' });

    // Non-proxy origin auth or mismatched proxy host/port MUST be denied
    expect(
      resolveHttpProxyAuthForChallenge({ isProxy: false, host: 'corp-proxy.example', port: 8080 }),
    ).toBeNull();
    expect(
      resolveHttpProxyAuthForChallenge({ isProxy: true, host: 'evil-proxy.example', port: 8080 }),
    ).toBeNull();
    expect(
      resolveHttpProxyAuthForChallenge({ isProxy: true, host: 'corp-proxy.example', port: 9999 }),
    ).toBeNull();

    // ClientRequest login handler injects once then cancels on retry to prevent 407 loop
    const req = new EventEmitter();
    attachAppProxyLoginHandler(req);
    const cb1 = vi.fn();
    const cb2 = vi.fn();
    req.emit('login', { isProxy: true, host: 'corp-proxy.example', port: 8080 }, cb1);
    req.emit('login', { isProxy: true, host: 'corp-proxy.example', port: 8080 }, cb2);
    expect(cb1).toHaveBeenCalledExactlyOnceWith('corp-user', 'corp-password');
    expect(cb2).toHaveBeenCalledExactlyOnceWith();
  });

  it('preserves HTTP/HTTPS proxy (with auth) for verifySsl:true via model-protocols resolver and honors off mode', async () => {
    const insecure = getInsecureDispatcher();
    await applyAppProxy(
      {
        proxyMode: 'custom',
        proxyUrl: 'http://127.0.0.1:7890',
        proxyUsername: 'u1',
      },
      {
        password: 'p1',
        defaultSession: { setProxy: vi.fn(async () => undefined) },
        researchSession: { setProxy: vi.fn(async () => undefined) },
      },
    );
    const upgraded = resolveEffectiveDispatcherForUrl(
      'https://api.openai.com/v1/chat/completions',
      insecure,
    );
    expect(upgraded).not.toBe(insecure);

    // Loopback target bypasses proxy even in custom mode
    const loopbackDisp = resolveEffectiveDispatcherForUrl(
      'http://127.0.0.1:11434/v1/models',
      insecure,
    );
    expect(loopbackDisp).toBe(insecure);

    // Direct mode (`off`) keeps bare insecure dispatcher
    await applyAppProxy(
      { proxyMode: 'off' },
      {
        defaultSession: { setProxy: vi.fn(async () => undefined) },
        researchSession: { setProxy: vi.fn(async () => undefined) },
      },
    );
    expect(
      resolveEffectiveDispatcherForUrl('https://api.openai.com/v1/chat/completions', insecure),
    ).toBe(insecure);
  });

  it('detectSystemProxy returns sanitized URL or null', async () => {
    expect(
      await detectSystemProxy({
        resolveElectronSystemProxy: async () => 'PROXY 127.0.0.1:7890; DIRECT',
      }),
    ).toBe('http://127.0.0.1:7890');

    expect(
      await detectSystemProxy({
        resolveElectronSystemProxy: async () => 'DIRECT',
        env: {},
      }),
    ).toBeNull();
  });

  it('testProxyConnection rejects non-whitelisted SSRF targets, probes in isolated partition, and scrubs secrets', async () => {
    // SSRF target rejected by strict Zod enum
    await expect(
      testProxyConnection({
        net: { proxyMode: 'off' },
        targetUrl: 'http://169.254.169.254/latest/meta-data' as never,
      }),
    ).rejects.toThrow();

    const tempClose = vi.fn(async () => undefined);
    const tempSetProxy = vi.fn(async () => undefined);
    const tempClearCache = vi.fn(async () => undefined);

    const okResult = await testProxyConnection(
      {
        net: {
          proxyMode: 'custom',
          proxyUrl: 'socks5h://proxy.example.test:1080',
          proxyUsername: 'tester',
          proxyPassword: 'super-secret-password-xyz',
        },
      },
      {
        createSocks5Bridge: async () => ({
          localHost: '127.0.0.1',
          localPort: 59999,
          localProxyUrl: 'socks5://127.0.0.1:59999',
          upstreamKey: 'socks5://proxy.example.test:1080',
          close: tempClose,
        }),
        createTestSession: async () => ({
          setProxy: tempSetProxy,
          resolveProxy: async () => 'SOCKS5 127.0.0.1:59999',
          clearCache: tempClearCache,
        }),
        performProbeRequest: async () => ({ statusCode: 204 }),
      },
    );

    expect(okResult.ok).toBe(true);
    expect(okResult.statusCode).toBe(204);
    expect(okResult.resolvedProxy).toBe('socks5h://proxy.example.test:1080');
    expect(JSON.stringify(okResult)).not.toContain('super-secret-password-xyz');
    expect(tempClose).toHaveBeenCalledOnce();
    expect(tempClearCache).toHaveBeenCalledOnce();

    // Error messages containing password must be scrubbed
    const failResult = await testProxyConnection(
      {
        net: {
          proxyMode: 'custom',
          proxyUrl: 'http://proxy.example.test:8080',
          proxyUsername: 'tester',
          proxyPassword: 'leaked-password-999',
        },
      },
      {
        createTestSession: async () => ({
          setProxy: vi.fn(async () => undefined),
          resolveProxy: async () => 'PROXY proxy.example.test:8080',
        }),
        performProbeRequest: async () => ({
          errorCode: 'NETWORK_ERROR',
          errorMessage: 'Failed via http://tester:leaked-password-999@proxy.example.test:8080',
        }),
      },
    );
    expect(failResult.ok).toBe(false);
    expect(JSON.stringify(failResult)).not.toContain('leaked-password-999');
  });

  it('resolveYtDlpProcessEnv preserves socks4a/5h schemes in custom mode and clears proxy env in off mode', async () => {
    const directEnv = await resolveYtDlpProcessEnv(
      'https://www.youtube.com/watch?v=test',
      {
        HTTP_PROXY: 'http://stale:8080',
        HTTPS_PROXY: 'http://stale:8080',
        ALL_PROXY: 'socks5://stale:1080',
      },
      { readAppProxyConfig: () => ({ proxyMode: 'off' }) },
    );
    expect(directEnv.HTTP_PROXY).toBeUndefined();
    expect(directEnv.HTTPS_PROXY).toBeUndefined();
    expect(directEnv.ALL_PROXY).toBeUndefined();

    const socks4aEnv = await resolveYtDlpProcessEnv(
      'https://www.youtube.com/watch?v=test',
      {},
      { readAppProxyConfig: () => ({ proxyMode: 'custom', proxyUrl: 'socks4a://127.0.0.1:1080' }) },
    );
    expect(socks4aEnv.ALL_PROXY).toBe('socks4a://127.0.0.1:1080');
    expect(socks4aEnv.HTTPS_PROXY).toBe('socks4a://127.0.0.1:1080');
    expect(socks4aEnv.NO_PROXY).toContain('127.0.0.1');
  });
});
