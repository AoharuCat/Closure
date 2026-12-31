import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOOPBACK_PROXY_BYPASS,
  buildChromiumProxyBypassRules,
  buildChromiumProxyPlan,
  clearProxyEnvVars,
  extractAndSanitizeProxyConfig,
  formatProxyUrlForChildProcess,
  matchesProxyBypassHost,
  parseElectronProxyString,
  parseProxyEndpoint,
  resolveProxyEndpointForTarget,
} from '@closure/shell-core/net/proxyRules';

describe('proxyRules single-source normalization and Chromium mapping', () => {
  it('parses and normalizes all supported schemes including socks4/4a/5/5h, bare socks://, bare host:port, and IPv6', () => {
    expect(parseProxyEndpoint('http://127.0.0.1:7890')).toMatchObject({
      protocol: 'http:',
      host: '127.0.0.1',
      port: 7890,
      sanitizedUrl: 'http://127.0.0.1:7890',
      chromiumUrl: 'http://127.0.0.1:7890',
      isHttpLike: true,
      isSocks5: false,
    });
    expect(parseProxyEndpoint('https://proxy.example.com:8443')).toMatchObject({
      protocol: 'https:',
      sanitizedUrl: 'https://proxy.example.com:8443',
      chromiumUrl: 'https://proxy.example.com:8443',
      isHttpLike: true,
    });
    expect(parseProxyEndpoint('socks4://127.0.0.1:1080')).toMatchObject({
      protocol: 'socks4:',
      sanitizedUrl: 'socks4://127.0.0.1:1080',
      chromiumUrl: 'socks4://127.0.0.1:1080',
      isSocks5: false,
    });
    expect(parseProxyEndpoint('socks4a://127.0.0.1:1080')).toMatchObject({
      protocol: 'socks4a:',
      sanitizedUrl: 'socks4a://127.0.0.1:1080',
      chromiumUrl: 'socks4://127.0.0.1:1080',
      isSocks5: false,
    });
    expect(parseProxyEndpoint('socks5://127.0.0.1:1080')).toMatchObject({
      protocol: 'socks5:',
      sanitizedUrl: 'socks5://127.0.0.1:1080',
      chromiumUrl: 'socks5://127.0.0.1:1080',
      isSocks5: true,
    });
    expect(parseProxyEndpoint('socks5h://127.0.0.1:1080')).toMatchObject({
      protocol: 'socks5h:',
      sanitizedUrl: 'socks5h://127.0.0.1:1080',
      chromiumUrl: 'socks5://127.0.0.1:1080',
      isSocks5: true,
    });
    // Bare socks:// MUST normalize to socks5:// so Chromium never treats it as SOCKS4.
    expect(parseProxyEndpoint('socks://127.0.0.1:1080')).toMatchObject({
      protocol: 'socks5:',
      sanitizedUrl: 'socks5://127.0.0.1:1080',
      chromiumUrl: 'socks5://127.0.0.1:1080',
      isSocks5: true,
    });
    expect(parseProxyEndpoint('127.0.0.1:7890')).toMatchObject({
      protocol: 'http:',
      sanitizedUrl: 'http://127.0.0.1:7890',
    });
    expect(parseProxyEndpoint('socks5h://[::1]:1080')).toMatchObject({
      protocol: 'socks5h:',
      host: '::1',
      authorityHost: '[::1]',
      port: 1080,
      sanitizedUrl: 'socks5h://[::1]:1080',
      chromiumUrl: 'socks5://[::1]:1080',
    });
  });

  it('rejects malformed or disallowed schemes and strips embedded user:pass@ safely', () => {
    expect(parseProxyEndpoint('ftp://127.0.0.1:21')).toBeUndefined();
    expect(parseProxyEndpoint('file:///etc/passwd')).toBeUndefined();
    expect(parseProxyEndpoint('javascript:alert(1)')).toBeUndefined();
    expect(parseProxyEndpoint('http://127.0.0.1:99999')).toBeUndefined();
    expect(parseProxyEndpoint('http://127.0.0.1:7890/extra')).toBeUndefined();
    expect(parseProxyEndpoint('127.0.0.1')).toBeUndefined();

    const withAuth = parseProxyEndpoint('socks5h://alice:p%40ss%3A1@proxy.local:1080');
    expect(withAuth).toMatchObject({
      protocol: 'socks5h:',
      sanitizedUrl: 'socks5h://proxy.local:1080',
      chromiumUrl: 'socks5://proxy.local:1080',
      embeddedUsername: 'alice',
      embeddedPassword: 'p@ss:1',
      isSocks5: true,
    });

    const extracted = extractAndSanitizeProxyConfig({
      proxyMode: 'custom',
      proxyUrl: 'http://bob:secret-pwd@127.0.0.1:7890',
    });
    expect(extracted.sanitizedConfig.proxyUrl).toBe('http://127.0.0.1:7890');
    expect(extracted.sanitizedConfig.proxyUsername).toBe('bob');
    expect(extracted.extractedPassword).toBe('secret-pwd');
    expect(JSON.stringify(extracted.sanitizedConfig)).not.toContain('secret-pwd');
  });

  it('builds Chromium plans for unified, per_protocol, PAC, direct, and authenticated SOCKS5 bridge', () => {
    expect(buildChromiumProxyPlan({ proxyMode: 'off' }).electronProxyConfig).toEqual({
      mode: 'direct',
    });
    expect(buildChromiumProxyPlan({ proxyMode: 'system' }).electronProxyConfig).toEqual({
      mode: 'system',
    });

    const pacPlan = buildChromiumProxyPlan({
      proxyMode: 'pac',
      proxyPacUrl: 'https://corp.example.com/proxy.pac',
      proxyBypass: '*.internal.corp',
    });
    expect(pacPlan.electronProxyConfig).toEqual({
      mode: 'pac_script',
      pacScript: 'https://corp.example.com/proxy.pac',
      proxyBypassRules: `${DEFAULT_LOOPBACK_PROXY_BYPASS},*.internal.corp`,
    });

    const perProtoInitial = buildChromiumProxyPlan(
      {
        proxyMode: 'custom',
        proxyProtocolMode: 'per_protocol',
        proxyHttpUrl: 'http://10.0.0.1:8080',
        proxyHttpsUrl: 'https://10.0.0.2:8443',
        proxySocksUrl: 'socks5h://10.0.0.3:1080',
        proxyBypass: 'example.local',
      },
      { hasCredentials: true },
    );
    expect(perProtoInitial.httpAuthTargets).toEqual([
      { host: '10.0.0.1', port: 8080 },
      { host: '10.0.0.2', port: 8443 },
    ]);
    expect(perProtoInitial.socks5AuthUpstreams.map((e) => e.sanitizedUrl)).toEqual([
      'socks5h://10.0.0.3:1080',
    ]);

    const bridgeMap = new Map([['socks5h://10.0.0.3:1080', 'socks5://127.0.0.1:54321']]);
    const perProtoBridged = buildChromiumProxyPlan(
      {
        proxyMode: 'custom',
        proxyProtocolMode: 'per_protocol',
        proxyHttpUrl: 'http://10.0.0.1:8080',
        proxyHttpsUrl: 'https://10.0.0.2:8443',
        proxySocksUrl: 'socks5h://10.0.0.3:1080',
        proxyBypass: 'example.local',
      },
      { hasCredentials: true, socks5BridgeMap: bridgeMap },
    );
    expect(perProtoBridged.electronProxyConfig).toEqual({
      mode: 'fixed_servers',
      proxyRules:
        'http=http://10.0.0.1:8080;https=https://10.0.0.2:8443;socks=socks5://127.0.0.1:54321',
      proxyBypassRules: `${DEFAULT_LOOPBACK_PROXY_BYPASS},example.local`,
    });
  });

  it('resolves target proxies, bypass matching, CLI child URLs, and Electron resolveProxy strings', () => {
    expect(buildChromiumProxyBypassRules('localhost, *.corp.local; 10.0.0.1')).toBe(
      'localhost,127.0.0.1,::1,*.corp.local,10.0.0.1',
    );
    expect(matchesProxyBypassHost('sub.corp.local', ['localhost', '*.corp.local'])).toBe(true);
    expect(matchesProxyBypassHost('[::1]', ['::1'])).toBe(true);

    const targetRes = resolveProxyEndpointForTarget(
      {
        proxyMode: 'custom',
        proxyProtocolMode: 'per_protocol',
        proxyHttpUrl: 'http://127.0.0.1:7890',
        proxySocksUrl: 'socks5h://127.0.0.1:1080',
      },
      'https://api.example.com/v1',
    );
    expect(targetRes.mode).toBe('proxy');
    expect(targetRes.endpoint?.sanitizedUrl).toBe('socks5h://127.0.0.1:1080');

    expect(
      formatProxyUrlForChildProcess(targetRes.endpoint!, {
        socks5BridgeLocalUrl: 'socks5://127.0.0.1:45678',
      }),
    ).toBe('socks5h://127.0.0.1:45678');

    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      PATH: '/usr/bin',
    };
    clearProxyEnvVars(env);
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.https_proxy).toBeUndefined();
    expect(env.ALL_PROXY).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');

    expect(parseElectronProxyString('SOCKS4 127.0.0.1:1080; DIRECT')?.sanitizedUrl).toBe(
      'socks4://127.0.0.1:1080',
    );
    expect(parseElectronProxyString('SOCKS5 127.0.0.1:1081')?.sanitizedUrl).toBe(
      'socks5://127.0.0.1:1081',
    );
    expect(parseElectronProxyString('DIRECT')).toBeUndefined();
  });
});
