import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Each resolver case provides its exact network configuration; loading the
// unrelated settings/host graph must not become part of this local proxy test.
vi.mock('../main/config/userPreferencesStore', () => ({
  readResearchNetConfig: () => {
    throw new Error('Expected explicit test network configuration');
  },
}));
import {
  AntigravityProxiedHttpsAgent,
  createAntigravityOAuthHttpsAgent,
  parseWinInetProxyServer,
  resetAntigravityProxyCacheForTest,
  resolveAntigravityOutboundProxy,
  resolveAntigravityProxyEnvironment,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityProxy';
import {
  parseGnomeGsettingsProxy,
  parseKdeKioslavercProxy,
  resetLinuxShellAndProxyCacheForTest as resetLinuxSystemProxyCacheForTest,
  resolveLinuxSystemProxy,
} from '@closure/shell-core/platform/adapter/linux/shellAndProxy';

const detectLinuxSystemProxyUrl = async (opts?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  skipEnv?: boolean;
  homedir?: () => string;
  getShellProxyEnv?: () => Readonly<Record<string, string | undefined>>;
  readFileText?: (p: string) => Promise<string | undefined>;
  execFileAsync?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;
}) =>
  (
    await resolveLinuxSystemProxy(
      'https://api.openai.com',
      { skipEnv: true, env: opts?.env, bypassCache: true },
      {
        env: opts?.env,
        homeDir: opts?.homedir?.(),
        getShellProxyEnv: opts?.getShellProxyEnv,
        readFileTextFn: opts?.readFileText,
        execFileFn: opts?.execFileAsync,
      },
    )
  )?.url;

afterEach(() => {
  resetAntigravityProxyCacheForTest();
  resetLinuxSystemProxyCacheForTest();
});

describe('antigravityProxy', () => {
  it('parses WinINET ProxyServer strings while rejecting credentials or unsafe schemes', () => {
    expect(parseWinInetProxyServer('127.0.0.1:3067')).toEqual({
      url: 'http://127.0.0.1:3067',
      protocol: 'http:',
      host: '127.0.0.1',
      port: 3067,
    });
    expect(
      parseWinInetProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892'),
    ).toEqual({
      url: 'http://127.0.0.1:7891',
      protocol: 'http:',
      host: '127.0.0.1',
      port: 7891,
    });
    expect(parseWinInetProxyServer('http://user:pass@127.0.0.1:3067')).toBeUndefined();
    expect(parseWinInetProxyServer('')).toBeUndefined();
  });

  it('resolves outbound proxy with precedence: explicit env -> Closure research-net config -> WinINET fallback', async () => {
    const fromEnv = await resolveAntigravityOutboundProxy({
      env: { HTTPS_PROXY: 'http://127.0.0.1:8888' },
      allowSystemFallback: true,
      readNetConfig: () => ({
        proxyMode: 'off',
        proxyUrl: '',
        tavilyKey: '',
        mineruToken: '',
        zoteroKey: '',
        zoteroUserId: '',
      }),
      detectWinInet: async () => ({
        url: 'http://127.0.0.1:3067',
        protocol: 'http:',
        host: '127.0.0.1',
        port: 3067,
      }),
    });
    expect(fromEnv?.port).toBe(8888);

    const explicitlyOff = await resolveAntigravityOutboundProxy({
      env: {},
      allowSystemFallback: true,
      readNetConfig: () => ({
        proxyMode: 'off',
        proxyUrl: 'http://127.0.0.1:9999',
        tavilyKey: '',
        mineruToken: '',
        zoteroKey: '',
        zoteroUserId: '',
      }),
      detectWinInet: async () => ({
        url: 'http://127.0.0.1:3067',
        protocol: 'http:',
        host: '127.0.0.1',
        port: 3067,
      }),
    });
    expect(explicitlyOff).toBeUndefined();

    const fromCustom = await resolveAntigravityOutboundProxy({
      env: {},
      allowSystemFallback: true,
      readNetConfig: () => ({
        proxyMode: 'custom',
        proxyUrl: 'http://127.0.0.1:7890',
        tavilyKey: '',
        mineruToken: '',
        zoteroKey: '',
        zoteroUserId: '',
      }),
      detectWinInet: async () => ({
        url: 'http://127.0.0.1:3067',
        protocol: 'http:',
        host: '127.0.0.1',
        port: 3067,
      }),
    });
    expect(fromCustom?.url).toBe('http://127.0.0.1:7890');

    const fromWinInet = await resolveAntigravityOutboundProxy({
      env: {},
      allowSystemFallback: true,
      readNetConfig: () => ({
        proxyMode: 'system',
        proxyUrl: '',
        tavilyKey: '',
        mineruToken: '',
        zoteroKey: '',
        zoteroUserId: '',
      }),
      detectWinInet: async () => ({
        url: 'http://127.0.0.1:3067',
        protocol: 'http:',
        host: '127.0.0.1',
        port: 3067,
      }),
    });
    expect(fromWinInet?.url).toBe('http://127.0.0.1:3067');

    const envOut = await resolveAntigravityProxyEnvironment({
      env: {},
      allowSystemFallback: true,
      readNetConfig: () => ({
        proxyMode: 'system',
        proxyUrl: '',
        tavilyKey: '',
        mineruToken: '',
        zoteroKey: '',
        zoteroUserId: '',
      }),
      detectWinInet: async () => ({
        url: 'http://127.0.0.1:3067',
        protocol: 'http:',
        host: '127.0.0.1',
        port: 3067,
      }),
    });
    expect(envOut).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:3067',
      HTTPS_PROXY: 'http://127.0.0.1:3067',
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
    });
  });

  it('creates https.Agent instances with rejectUnauthorized: true and fails closed on non-200 CONNECT or abort', async () => {
    const direct = createAntigravityOAuthHttpsAgent(undefined);
    expect(direct).toBeInstanceOf(https.Agent);
    expect(direct.options.rejectUnauthorized).toBe(true);

    const server = http.createServer();
    let seenAuthority = '';
    server.on('connect', (req, clientSocket) => {
      seenAuthority = req.url ?? '';
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const proxied = createAntigravityOAuthHttpsAgent({
        url: `http://127.0.0.1:${port}`,
        protocol: 'http:',
        host: '127.0.0.1',
        port,
      });
      expect(proxied).toBeInstanceOf(https.Agent);
      expect(proxied).toBeInstanceOf(AntigravityProxiedHttpsAgent);
      expect(proxied.options.rejectUnauthorized).toBe(true);

      await expect(
        new Promise((resolve, reject) => {
          const req = https.request(
            {
              hostname: 'oauth2.googleapis.com',
              port: 443,
              path: '/token',
              method: 'POST',
              agent: proxied,
            },
            resolve,
          );
          req.on('error', reject);
          req.end();
        }),
      ).rejects.toThrow('cli-native-auth-refresh-network-failed');
      expect(seenAuthority).toBe('oauth2.googleapis.com:443');

      const abortedController = new AbortController();
      abortedController.abort();
      const abortedAgent = createAntigravityOAuthHttpsAgent(
        { url: `http://127.0.0.1:${port}`, protocol: 'http:', host: '127.0.0.1', port },
        abortedController.signal,
      );
      await expect(
        new Promise((resolve, reject) => {
          const req = https.request(
            {
              hostname: 'oauth2.googleapis.com',
              port: 443,
              path: '/token',
              method: 'POST',
              agent: abortedAgent,
            },
            resolve,
          );
          req.on('error', reject);
          req.end();
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('parses Linux GNOME gsettings & KDE kioslaverc proxies and respects cached shell proxy precedence', async () => {
    expect(
      parseGnomeGsettingsProxy(
        [
          "org.gnome.system.proxy mode 'manual'",
          "org.gnome.system.proxy.http host '127.0.0.1'",
          'org.gnome.system.proxy.http port 7890',
          "org.gnome.system.proxy.https host '127.0.0.1'",
          'org.gnome.system.proxy.https port 7891',
        ].join('\n'),
      ),
    ).toBe('http://127.0.0.1:7891');

    expect(
      parseGnomeGsettingsProxy(
        "org.gnome.system.proxy mode 'none'\norg.gnome.system.proxy.http host '127.0.0.1'\norg.gnome.system.proxy.http port 7890\n",
      ),
    ).toBeUndefined();

    expect(
      parseKdeKioslavercProxy(
        [
          '[Proxy Settings]',
          'ProxyType=1',
          'httpProxy=http://127.0.0.1 8080',
          'httpsProxy=http://127.0.0.1 8443',
        ].join('\n'),
      ),
    ).toBe('http://127.0.0.1:8443');
    expect(
      parseKdeKioslavercProxy('[Proxy Settings]\nProxyType=0\nhttpsProxy=http://127.0.0.1 8443\n'),
    ).toBeUndefined();

    // Precedence: cached login shell proxy -> KDE kioslaverc -> GNOME gsettings.
    const fromShell = await detectLinuxSystemProxyUrl({
      platform: 'linux',
      getShellProxyEnv: () => ({ HTTPS_PROXY: 'http://127.0.0.1:7777' }),
      readFileText: async () => '[Proxy Settings]\nProxyType=1\nhttpsProxy=http://127.0.0.1 8443\n',
    });
    expect(fromShell).toBe('http://127.0.0.1:7777');

    const fromKde = await detectLinuxSystemProxyUrl({
      platform: 'linux',
      getShellProxyEnv: () => ({}),
      homedir: () => '/home/alice',
      env: {},
      readFileText: async () =>
        '[Proxy Settings]\nProxyType=1\nsocksProxy=socks://127.0.0.1 1080\n',
    });
    expect(fromKde).toBe('socks5://127.0.0.1:1080');

    const fromGnome = await detectLinuxSystemProxyUrl({
      platform: 'linux',
      getShellProxyEnv: () => ({}),
      homedir: () => '/home/alice',
      env: { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' },
      readFileText: async () => undefined,
      execFileAsync: async () => ({
        stdout:
          "org.gnome.system.proxy mode 'manual'\norg.gnome.system.proxy.http host '127.0.0.1'\norg.gnome.system.proxy.http port 7890\n",
        stderr: '',
      }),
    });
    expect(fromGnome).toBe('http://127.0.0.1:7890');

    const resolvedViaLinux = await resolveAntigravityOutboundProxy({
      env: {},
      allowSystemFallback: true,
      readNetConfig: () => ({
        proxyMode: 'system',
        proxyUrl: '',
        tavilyKey: '',
        mineruToken: '',
        zoteroKey: '',
        zoteroUserId: '',
      }),
      detectLinux: async () => ({
        url: 'http://127.0.0.1:7890',
        protocol: 'http:',
        host: '127.0.0.1',
        port: 7890,
      }),
    });
    expect(resolvedViaLinux?.url).toBe('http://127.0.0.1:7890');
  });

  it('ignores empty/zero/out-of-range KDE kioslaverc proxy entries so fallback to httpProxy, socksProxy, and GNOME works', async () => {
    // KDE Plasma kcm_proxy writes `http:// 0` or `http://127.0.0.1 0` for unconfigured fields.
    expect(
      parseKdeKioslavercProxy(
        [
          '[Proxy Settings]',
          'ProxyType=1',
          'httpsProxy=http:// 0',
          'httpProxy=http://127.0.0.1 7890',
        ].join('\n'),
      ),
    ).toBe('http://127.0.0.1:7890');

    expect(
      parseKdeKioslavercProxy(
        [
          '[Proxy Settings]',
          'ProxyType=1',
          'httpsProxy=http://127.0.0.1 0',
          'httpProxy=http:// 0',
          'socksProxy=socks://127.0.0.1 1080',
        ].join('\n'),
      ),
    ).toBe('socks5://127.0.0.1:1080');

    expect(
      parseKdeKioslavercProxy(
        [
          '[Proxy Settings]',
          'ProxyType=1',
          'httpsProxy=http://127.0.0.1 99999',
          'httpProxy=http://127.0.0.1',
          'socksProxy=ftp://127.0.0.1:1080',
        ].join('\n'),
      ),
    ).toBeUndefined();

    expect(
      parseKdeKioslavercProxy('[Proxy Settings]\nProxyType=1\nhttpsProxy=https://proxy.corp:443\n'),
    ).toBe('https://proxy.corp:443');
    expect(
      parseKdeKioslavercProxy('[Proxy Settings]\nProxyType=1\nhttpProxy=http://[::1] 80\n'),
    ).toBe('http://[::1]:80');

    // Invalid KDE entries must not short-circuit GNOME fallback in detectLinuxSystemProxyUrl.
    const fallbackToGnome = await detectLinuxSystemProxyUrl({
      platform: 'linux',
      getShellProxyEnv: () => ({}),
      homedir: () => '/home/alice',
      env: { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' },
      readFileText: async () =>
        '[Proxy Settings]\nProxyType=1\nhttpsProxy=http:// 0\nhttpProxy=http://127.0.0.1 0\n',
      execFileAsync: async () => ({
        stdout:
          "org.gnome.system.proxy mode 'manual'\norg.gnome.system.proxy.http host '127.0.0.1'\norg.gnome.system.proxy.http port 7890\n",
        stderr: '',
      }),
    });
    expect(fallbackToGnome).toBe('http://127.0.0.1:7890');
  });
});
