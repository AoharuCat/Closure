import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import {
  sanitizeAgyProxyEnvironment,
  sanitizeAgyProxyUrl,
} from '@closure/model-protocols/antigravityCli/nativeProtocol';
import { readResearchNetConfig } from '../../ipc/configIpc';
import { detectLinuxSystemProxyUrl, resetLinuxSystemProxyCacheForTest } from './linuxSystemProxy';
import {
  resetSystemProxyCacheForTest,
  resolveMacosSystemProxy,
} from '../../platform/systemProxyResolver';

const execFileAsync = promisify(execFile);
const WININET_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const CACHE_TTL_MS = 30_000;
const LOOPBACK_PROBE_TIMEOUT_MS = 200;

export interface ResolvedAntigravityProxy {
  readonly url: string;
  readonly protocol: 'http:' | 'https:' | 'socks5:' | 'socks5h:';
  readonly host: string;
  readonly port: number;
}

let cachedWinInetProxy:
  | { expiresAt: number; value: ResolvedAntigravityProxy | undefined }
  | undefined;
let inFlightWinInetProxy: Promise<ResolvedAntigravityProxy | undefined> | undefined;

export function resetAntigravityProxyCacheForTest(): void {
  cachedWinInetProxy = undefined;
  inFlightWinInetProxy = undefined;
  resetLinuxSystemProxyCacheForTest();
  resetSystemProxyCacheForTest();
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
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parts = trimmed
    .split(';')
    .map((item) => item.trim())
    .filter(Boolean);
  let candidate: string | undefined;
  for (const key of ['https=', 'http=']) {
    const hit = parts.find((item) => item.toLowerCase().startsWith(key));
    if (hit) {
      candidate = hit.slice(key.length).trim();
      break;
    }
  }
  candidate ??= parts.find((item) => !item.includes('='));
  if (!candidate) return undefined;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)
    ? candidate
    : `http://${candidate}`;
  return parseResolvedProxy(withScheme);
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

export function probeLoopbackTcpPort(
  host: string,
  port: number,
  timeoutMs = LOOPBACK_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (!isLoopbackHost(host)) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host: host === 'localhost' ? '127.0.0.1' : host, port });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function detectWindowsSystemProxy(
  probe = probeLoopbackTcpPort,
): Promise<ResolvedAntigravityProxy | undefined> {
  if (process.platform !== 'win32') return undefined;
  const now = Date.now();
  if (cachedWinInetProxy && cachedWinInetProxy.expiresAt > now) return cachedWinInetProxy.value;
  if (probe === probeLoopbackTcpPort && inFlightWinInetProxy) return inFlightWinInetProxy;
  const work = (async (): Promise<ResolvedAntigravityProxy | undefined> => {
    let resolved: ResolvedAntigravityProxy | undefined;
    try {
      const { stdout } = await execFileAsync('reg.exe', ['query', WININET_REG_KEY], {
        windowsHide: true,
        timeout: 1500,
      });
      const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/m.exec(stdout);
      const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/m.exec(stdout);
      const enabled = enableMatch ? Number.parseInt(enableMatch[1], 16) !== 0 : false;
      const parsed = parseWinInetProxyServer(serverMatch?.[1]);
      if (parsed) {
        if (isLoopbackHost(parsed.host)) {
          if (await probe(parsed.host, parsed.port)) resolved = parsed;
        } else if (enabled) {
          resolved = parsed;
        }
      }
    } catch {
      resolved = undefined;
    }
    cachedWinInetProxy = { expiresAt: Date.now() + CACHE_TTL_MS, value: resolved };
    return resolved;
  })();
  if (probe === probeLoopbackTcpPort) {
    inFlightWinInetProxy = work;
    void work.finally(() => {
      if (inFlightWinInetProxy === work) inFlightWinInetProxy = undefined;
    });
  }
  return work;
}

async function detectLinuxSystemProxy(
  probe = probeLoopbackTcpPort,
): Promise<ResolvedAntigravityProxy | undefined> {
  if (process.platform !== 'linux') return undefined;
  const raw = await detectLinuxSystemProxyUrl();
  const parsed = parseResolvedProxy(raw);
  if (!parsed) return undefined;
  if (isLoopbackHost(parsed.host) && !(await probe(parsed.host, parsed.port))) {
    return undefined;
  }
  return parsed;
}

export interface ResolveAntigravityProxyOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly allowSystemFallback?: boolean;
  readonly readNetConfig?: typeof readResearchNetConfig;
  readonly detectWinInet?: () => Promise<ResolvedAntigravityProxy | undefined>;
  readonly detectLinux?: () => Promise<ResolvedAntigravityProxy | undefined>;
  readonly detectMacosProxy?: () => Promise<ResolvedAntigravityProxy | undefined>;
}

async function detectDarwinSystemProxy(): Promise<ResolvedAntigravityProxy | undefined> {
  if (process.platform !== 'darwin') return undefined;
  const resolved = await resolveMacosSystemProxy('https://cloudcode-pa.googleapis.com', {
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
    const netCfg = (options.readNetConfig ?? readResearchNetConfig)();
    if (netCfg.proxyMode === 'off') return undefined;
    if (netCfg.proxyMode === 'custom' && netCfg.proxyUrl) {
      const custom = parseResolvedProxy(netCfg.proxyUrl);
      if (custom) return custom;
    }
  } catch {
    // Electron paths may not be initialized in standalone CLI contexts; continue to OS proxy check.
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
