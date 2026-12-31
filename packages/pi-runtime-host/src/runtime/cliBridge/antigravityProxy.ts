import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import {
  sanitizeAgyProxyEnvironment,
  sanitizeAgyProxyUrl,
} from '@closure/model-protocols/antigravityCli/nativeProtocol';
import type { ResearchNetConfig } from '@closure/shared-contracts';
import { getProxyConfigLoader } from '@closure/shell-core/core/hostNetPort';
import {
  resetDarwinShellAndProxyCacheForTest,
  resolveDarwinSystemProxy,
} from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import {
  resetLinuxShellAndProxyCacheForTest,
  resolveLinuxSystemProxy,
} from '@closure/shell-core/platform/adapter/linux/shellAndProxy';
import {
  isLoopbackHost,
  probeLoopbackTcpPort,
} from '@closure/shell-core/platform/adapter/sharedProxy';
import {
  parseWinInetProxyServer as parseWinInetProxyServerShared,
  resetWin32ProxyCacheForTest,
  resolveWindowsSystemProxy,
} from '@closure/shell-core/platform/adapter/win32/proxyAndReg';

export { probeLoopbackTcpPort };

export interface ResolvedAntigravityProxy {
  readonly url: string;
  readonly protocol: 'http:' | 'https:' | 'socks5:' | 'socks5h:';
  readonly host: string;
  readonly port: number;
}

export function resetAntigravityProxyCacheForTest(): void {
  resetWin32ProxyCacheForTest();
  resetLinuxShellAndProxyCacheForTest();
  resetDarwinShellAndProxyCacheForTest();
}

function parseResolvedProxy(raw: string | undefined): ResolvedAntigravityProxy | undefined {
  const normalized = sanitizeAgyProxyUrl(raw);
  if (!normalized) return undefined;
  const parsed = new URL(normalized);
  const protocol = parsed.protocol as ResolvedAntigravityProxy['protocol'];
  return {
    url: normalized,
    protocol,
    host: parsed.hostname.replace(/^\[|\]$/g, ''),
    port: Number(parsed.port),
  };
}

export function parseWinInetProxyServer(
  raw: string | undefined,
): ResolvedAntigravityProxy | undefined {
  const parsed = parseWinInetProxyServerShared(raw);
  return parsed ? parseResolvedProxy(parsed.url) : undefined;
}

async function detectWindowsSystemProxy(
  probe = probeLoopbackTcpPort,
): Promise<ResolvedAntigravityProxy | undefined> {
  if (process.platform !== 'win32') return undefined;
  const resolved = await resolveWindowsSystemProxy(
    'https://cloudcode-pa.googleapis.com',
    { skipEnv: true },
    probe === probeLoopbackTcpPort ? {} : { probeLoopbackFn: probe },
  );
  return resolved ? parseResolvedProxy(resolved.url) : undefined;
}

async function detectLinuxSystemProxy(
  probe = probeLoopbackTcpPort,
): Promise<ResolvedAntigravityProxy | undefined> {
  if (process.platform !== 'linux') return undefined;
  const resolved = await resolveLinuxSystemProxy('https://cloudcode-pa.googleapis.com', {
    skipEnv: true,
  });
  const parsed = resolved ? parseResolvedProxy(resolved.url) : undefined;
  if (!parsed) return undefined;
  if (isLoopbackHost(parsed.host) && !(await probe(parsed.host, parsed.port))) {
    return undefined;
  }
  return parsed;
}

export interface ResolveAntigravityProxyOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly allowSystemFallback?: boolean;
  readonly readNetConfig?: () => ResearchNetConfig | undefined;
  readonly detectWinInet?: () => Promise<ResolvedAntigravityProxy | undefined>;
  readonly detectLinux?: () => Promise<ResolvedAntigravityProxy | undefined>;
  readonly detectMacosProxy?: () => Promise<ResolvedAntigravityProxy | undefined>;
}

async function detectDarwinSystemProxy(): Promise<ResolvedAntigravityProxy | undefined> {
  if (process.platform !== 'darwin') return undefined;
  const resolved = await resolveDarwinSystemProxy('https://cloudcode-pa.googleapis.com', {
    skipEnv: true,
  });
  if (!resolved) return undefined;
  return parseResolvedProxy(resolved.url);
}

export async function resolveAntigravityOutboundProxy(
  options: ResolveAntigravityProxyOptions = {},
): Promise<ResolvedAntigravityProxy | undefined> {
  const env = options.env ?? process.env;
  const envSanitized = sanitizeAgyProxyEnvironment(env);
  const explicit = parseResolvedProxy(
    envSanitized.HTTPS_PROXY ?? envSanitized.HTTP_PROXY ?? envSanitized.ALL_PROXY,
  );
  if (explicit) return explicit;

  const allowSystem = options.allowSystemFallback ?? !process.env.VITEST;
  if (!allowSystem) return undefined;

  try {
    const netCfg = options.readNetConfig
      ? options.readNetConfig()
      : getProxyConfigLoader()?.()?.config;
    if (netCfg?.proxyMode === 'off') return undefined;
    if (netCfg?.proxyMode === 'custom' && netCfg.proxyUrl) {
      const custom = parseResolvedProxy(netCfg.proxyUrl);
      if (custom) return custom;
    }
  } catch {
    // Host paths may not be initialized in standalone CLI contexts; continue to OS proxy check.
  }

  if (process.platform === 'darwin' || options.detectMacosProxy) {
    const macProxy = await (options.detectMacosProxy ?? detectDarwinSystemProxy)();
    if (macProxy) return macProxy;
  }

  if (options.detectLinux) return await options.detectLinux();
  if (options.detectWinInet) return await options.detectWinInet();
  if (process.platform === 'linux') return await detectLinuxSystemProxy();
  return await detectWindowsSystemProxy();
}

export async function resolveAntigravityProxyEnvironment(
  options: ResolveAntigravityProxyOptions = {},
): Promise<Record<string, string>> {
  const proxy = await resolveAntigravityOutboundProxy(options);
  if (!proxy) return {};
  return sanitizeAgyProxyEnvironment({
    HTTP_PROXY: proxy.url,
    HTTPS_PROXY: proxy.url,
    ...(proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:'
      ? { ALL_PROXY: proxy.url }
      : {}),
  });
}

export class AntigravityProxiedHttpsAgent extends https.Agent {
  constructor(
    private readonly proxyHost: string,
    private readonly proxyPort: number,
    private readonly signal?: AbortSignal,
  ) {
    super({ keepAlive: false, rejectUnauthorized: true });
  }

  override createConnection(
    opts: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): net.Socket | null {
    // Node permits callback(err) on failure, although its current declaration requires a stream.
    const cb = (callback ?? (() => {})) as (err: Error | null, stream?: Duplex) => void;
    const rawHost = String(
      (opts as { servername?: string }).servername || opts.hostname || opts.host || '',
    ).trim();
    const targetHost = rawHost.replace(/^\[|\]$/g, '');
    const targetPort = Number(opts.port || 443);
    if (!targetHost || !Number.isSafeInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      queueMicrotask(() => cb(new Error('cli-native-auth-refresh-network-failed')));
      return null;
    }
    if (this.signal?.aborted) {
      queueMicrotask(() => cb(new DOMException('CLI turn cancelled', 'AbortError')));
      return null;
    }
    const authority = targetHost.includes(':')
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`;
    let done = false;
    const finish = (err: Error | null, stream?: net.Socket) => {
      if (done) return;
      done = true;
      this.signal?.removeEventListener('abort', onAbort);
      cb(err, stream);
    };
    const connectReq = http.request({
      host: this.proxyHost,
      port: this.proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
      agent: false,
    });
    const onAbort = () => {
      connectReq.destroy();
      finish(new DOMException('CLI turn cancelled', 'AbortError'));
    };
    this.signal?.addEventListener('abort', onAbort, { once: true });
    connectReq.once('connect', (res, socket, head) => {
      if (this.signal?.aborted || res.statusCode !== 200) {
        socket.destroy();
        finish(new Error('cli-native-auth-refresh-network-failed'));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: targetHost,
        rejectUnauthorized: true,
        ...(head && head.length > 0 ? { Buffer: head } : {}),
      });
      finish(null, tlsSocket);
    });
    connectReq.once('error', () => {
      finish(new Error('cli-native-auth-refresh-network-failed'));
    });
    connectReq.end();
    return null;
  }
}

export function createAntigravityOAuthHttpsAgent(
  proxy: ResolvedAntigravityProxy | undefined,
  signal?: AbortSignal,
): https.Agent {
  if (proxy && proxy.protocol === 'http:') {
    return new AntigravityProxiedHttpsAgent(proxy.host, proxy.port, signal);
  }
  return new https.Agent({ keepAlive: false, rejectUnauthorized: true });
}
