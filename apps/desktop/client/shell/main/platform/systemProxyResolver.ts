import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_PROXY_PROBE_TIMEOUT_MS = 1500;
const SCUTIL_CACHE_TTL_MS = 15_000;
const MAX_PROXY_URL_LENGTH = 512;

export type SystemProxyProtocol = 'http:' | 'https:' | 'socks5:' | 'socks5h:';

export interface ResolvedSystemProxyInfo {
  readonly url: string;
  readonly protocol: SystemProxyProtocol;
  readonly host: string;
  readonly port: number;
  readonly noProxy: readonly string[];
  readonly source: 'env' | 'electron-session' | 'scutil';
}

export interface ParsedScutilProxyConfig {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly socksProxy?: string;
  readonly exceptionsList: readonly string[];
}

export interface SystemProxyResolverDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly skipEnv?: boolean;
  readonly timeoutMs?: number;
  readonly resolveElectronProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly execFileAsync?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; encoding: 'utf8' },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly bypassCache?: boolean;
}

let cachedScutilConfig: { expiresAt: number; value: ParsedScutilProxyConfig } | undefined;

export function resetSystemProxyCacheForTest(): void {
  cachedScutilConfig = undefined;
}

function sanitizeProxyUrl(raw: string | undefined):
  | {
      url: string;
      protocol: SystemProxyProtocol;
      host: string;
      port: number;
    }
  | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PROXY_URL_LENGTH || /[\0\r\n\s]/.test(trimmed)) {
    return undefined;
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'socks5:' &&
    parsed.protocol !== 'socks5h:'
  ) {
    return undefined;
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.hash) {
    return undefined;
  }
  const portNum = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : parsed.protocol === 'http:'
        ? 80
        : 1080;
  if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) {
    return undefined;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const authorityHost = host.includes(':') ? `[${host}]` : host;
  return {
    url: `${parsed.protocol}//${authorityHost}:${portNum}`,
    protocol: parsed.protocol,
    host,
    port: portNum,
  };
}

function splitNoProxy(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !/[\0\r\n]/.test(entry));
}

export function matchesNoProxyHost(targetHostname: string, noProxy: readonly string[]): boolean {
  const host = targetHostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || noProxy.length === 0) return false;
  for (const rawPattern of noProxy) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === '*') return true;
    // Extract host from bracketed IPv6 (`[::1]` or `[::1]:11434`) or single-colon `host:port`,
    // while preserving bare multi-colon IPv6 literals such as `::1`.
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(pattern);
    const singleColonPort = !bracketed ? /^([^:]+):\d+$/.exec(pattern) : null;
    const patternHost = bracketed ? bracketed[1]! : singleColonPort ? singleColonPort[1]! : pattern;
    if (!patternHost) continue;
    if (patternHost === host) return true;
    if (patternHost.startsWith('*.')) {
      const suffix = patternHost.slice(1); // `.example.com`
      if (host.endsWith(suffix) || host === suffix.slice(1)) return true;
    } else if (patternHost.startsWith('.')) {
      if (host.endsWith(patternHost) || host === patternHost.slice(1)) return true;
    } else if (host.endsWith(`.${patternHost}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Parses Electron/Chromium `session.resolveProxy()` output (e.g.
 * `"PROXY 127.0.0.1:7890; DIRECT"`, `"HTTPS proxy.local:8443"`, `"SOCKS5 127.0.0.1:1080"`).
 */
export function parseElectronResolveProxyResult(
  raw: string | undefined,
): { url: string; protocol: SystemProxyProtocol; host: string; port: number } | undefined {
  if (!raw) return undefined;
  const directives = raw
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const directive of directives) {
    const upper = directive.toUpperCase();
    if (upper === 'DIRECT') return undefined;
    const match = /^(PROXY|HTTP|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+(\S+)$/i.exec(directive);
    if (!match) continue;
    const kind = match[1]!.toUpperCase();
    const target = match[2]!;
    if (kind === 'SOCKS4') continue;
    const scheme: SystemProxyProtocol =
      kind === 'HTTPS' ? 'https:' : kind === 'SOCKS' || kind === 'SOCKS5' ? 'socks5:' : 'http:';
    const parsed = sanitizeProxyUrl(`${scheme}//${target}`);
    if (parsed) return parsed;
  }
  return undefined;
}

/**
 * Parses macOS `scutil --proxy` output into HTTP/HTTPS/SOCKS5 endpoints and `ExceptionsList`.
 */
export function parseScutilProxyOutput(stdout: string): ParsedScutilProxyConfig {
  const kv = new Map<string, string>();
  const exceptionsList: string[] = [];
  let inExceptions = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false;
        continue;
      }
      const exMatch = /^\d+\s*:\s*(.+)$/.exec(line);
      if (exMatch?.[1]) {
        const entry = exMatch[1].trim();
        if (entry && !/[\0\r\n]/.test(entry)) exceptionsList.push(entry);
      }
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true;
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (kvMatch?.[1] && kvMatch[2] !== undefined) {
      kv.set(kvMatch[1], kvMatch[2].trim());
    }
  }

  const buildUrl = (
    enableKey: string,
    hostKey: string,
    portKey: string,
    scheme: SystemProxyProtocol,
  ): string | undefined => {
    if (kv.get(enableKey) !== '1') return undefined;
    const host = kv.get(hostKey)?.trim();
    const port = kv.get(portKey)?.trim();
    if (!host || !port) return undefined;
    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return sanitizeProxyUrl(`${scheme}//${formattedHost}:${port}`)?.url;
  };

  return {
    httpProxy: buildUrl('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http:'),
    httpsProxy: buildUrl('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http:'),
    socksProxy: buildUrl('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5:'),
    exceptionsList,
  };
}

async function resolveViaElectronSession(
  targetUrl: string,
  deps: SystemProxyResolverDeps,
): Promise<string | undefined> {
  if (deps.resolveElectronProxy) {
    try {
      return await deps.resolveElectronProxy(targetUrl);
    } catch {
      return undefined;
    }
  }
  try {
    const mod = (await import('electron')) as {
      session?: { defaultSession?: { resolveProxy?: (url: string) => Promise<string> } };
      default?: {
        session?: { defaultSession?: { resolveProxy?: (url: string) => Promise<string> } };
      };
    };
    const defaultSession = mod.session?.defaultSession ?? mod.default?.session?.defaultSession;
    if (defaultSession && typeof defaultSession.resolveProxy === 'function') {
      return await defaultSession.resolveProxy(targetUrl);
    }
  } catch {
    // Non-Electron Node or session unavailable before app ready
  }
  return undefined;
}

async function readScutilProxyConfig(
  deps: SystemProxyResolverDeps,
): Promise<ParsedScutilProxyConfig | undefined> {
  const useCache = !deps.bypassCache && !deps.execFileAsync;
  const now = Date.now();
  if (useCache && cachedScutilConfig && cachedScutilConfig.expiresAt > now) {
    return cachedScutilConfig.value;
  }
  const runExec =
    deps.execFileAsync ?? ((file, argv, opts) => execFileAsync(file, [...argv], opts));
  try {
    const { stdout } = await runExec('/usr/sbin/scutil', ['--proxy'], {
      timeout: deps.timeoutMs ?? DEFAULT_PROXY_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
    });
    const parsed = parseScutilProxyOutput(stdout);
    if (useCache) {
      cachedScutilConfig = { expiresAt: now + SCUTIL_CACHE_TTL_MS, value: parsed };
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function resolveEnvProxyForUrl(
  parsedTarget: URL,
  env: NodeJS.ProcessEnv,
): ResolvedSystemProxyInfo | undefined {
  const noProxy = splitNoProxy(env.NO_PROXY ?? env.no_proxy);
  if (matchesNoProxyHost(parsedTarget.hostname, noProxy)) {
    return undefined;
  }
  const isHttps = parsedTarget.protocol === 'https:';
  const candidates = isHttps
    ? [
        env.HTTPS_PROXY,
        env.https_proxy,
        env.ALL_PROXY,
        env.all_proxy,
        env.HTTP_PROXY,
        env.http_proxy,
      ]
    : [
        env.HTTP_PROXY,
        env.http_proxy,
        env.ALL_PROXY,
        env.all_proxy,
        env.HTTPS_PROXY,
        env.https_proxy,
      ];

  for (const raw of candidates) {
    const parsed = sanitizeProxyUrl(raw);
    if (parsed) {
      return { ...parsed, noProxy, source: 'env' };
    }
  }
  return undefined;
}

/**
 * Resolves the effective system proxy for `targetUrl`:
 * 1. Explicit proxy environment variables (respecting `NO_PROXY`) unless `skipEnv` is set;
 * 2. Electron `session.defaultSession.resolveProxy(targetUrl)` when available;
 * 3. macOS `scutil --proxy` fallback (1500ms timeout + 15s cache, honoring `ExceptionsList`).
 */
export async function resolveMacosSystemProxy(
  targetUrl: string,
  deps: SystemProxyResolverDeps = {},
): Promise<ResolvedSystemProxyInfo | undefined> {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return undefined;
  }

  const env = deps.env ?? process.env;
  const envNoProxy = splitNoProxy(env.NO_PROXY ?? env.no_proxy);
  if (!deps.skipEnv) {
    const fromEnv = resolveEnvProxyForUrl(parsedTarget, env);
    if (fromEnv) return fromEnv;
  }

  const electronRaw = await resolveViaElectronSession(parsedTarget.href, deps);
  if (electronRaw !== undefined) {
    const parsed = parseElectronResolveProxyResult(electronRaw);
    if (parsed) {
      return {
        ...parsed,
        noProxy: envNoProxy,
        source: 'electron-session',
      };
    }
    if (/^\s*DIRECT\b/i.test(electronRaw)) {
      return undefined;
    }
  }

  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') {
    return undefined;
  }

  const scutil = await readScutilProxyConfig(deps);
  if (!scutil) return undefined;
  const combinedNoProxy = [...new Set([...scutil.exceptionsList, ...envNoProxy])];
  if (matchesNoProxyHost(parsedTarget.hostname, combinedNoProxy)) {
    return undefined;
  }
  const preferredUrl =
    parsedTarget.protocol === 'https:'
      ? (scutil.httpsProxy ?? scutil.httpProxy ?? scutil.socksProxy)
      : (scutil.httpProxy ?? scutil.httpsProxy ?? scutil.socksProxy);
  const parsed = sanitizeProxyUrl(preferredUrl);
  if (!parsed) return undefined;
  return {
    ...parsed,
    noProxy: combinedNoProxy,
    source: 'scutil',
  };
}

function hasEnvVarCaseInsensitive(env: NodeJS.ProcessEnv, upperKey: string): boolean {
  const lowerKey = upperKey.toLowerCase();
  return Boolean(env[upperKey]?.trim() || env[lowerKey]?.trim());
}

/**
 * Builds proxy environment variables for child CLI/MCP processes without
 * overriding any proxy variable explicitly configured in `baseEnv`.
 */
export function buildCliProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  proxyInfo: ResolvedSystemProxyInfo | undefined,
): Record<string, string> {
  if (!proxyInfo) return {};
  const result: Record<string, string> = {};
  if (!hasEnvVarCaseInsensitive(baseEnv, 'HTTP_PROXY')) {
    result.HTTP_PROXY = proxyInfo.url;
  }
  if (!hasEnvVarCaseInsensitive(baseEnv, 'HTTPS_PROXY')) {
    result.HTTPS_PROXY = proxyInfo.url;
  }
  if (
    (proxyInfo.protocol === 'socks5:' || proxyInfo.protocol === 'socks5h:') &&
    !hasEnvVarCaseInsensitive(baseEnv, 'ALL_PROXY')
  ) {
    result.ALL_PROXY = proxyInfo.url;
  }
  if (proxyInfo.noProxy.length > 0 && !hasEnvVarCaseInsensitive(baseEnv, 'NO_PROXY')) {
    result.NO_PROXY = proxyInfo.noProxy.join(',');
  }
  return result;
}

/**
 * Returns `true` if `targetUrl` should route through an active system proxy
 * (signaling callers like `mcp/scopedFetch.ts` to prefer Electron `systemFetch`
 * so macOS CFNetwork proxies & Keychain root CAs are honored).
 *
 * Security: queries Electron `session.defaultSession.resolveProxy(url)` first so an
 * explicit `DIRECT` routing decision is authoritative and prevents stale ambient
 * `HTTP_PROXY` env vars from bypassing DNS-pinning SSRF protection. Falls back to
 * `darwin` `scutil`/env only when Electron session resolution is unavailable.
 */
export async function hasActiveSystemProxyForUrl(
  targetUrl: string,
  deps: SystemProxyResolverDeps = {},
): Promise<boolean> {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    return false;
  }

  const electronRaw = await resolveViaElectronSession(parsedTarget.href, deps);
  if (electronRaw !== undefined) {
    if (parseElectronResolveProxyResult(electronRaw)) return true;
    if (/^\s*DIRECT\b/i.test(electronRaw)) return false;
  }

  const resolved = await resolveMacosSystemProxy(parsedTarget.href, deps);
  return resolved !== undefined;
}
