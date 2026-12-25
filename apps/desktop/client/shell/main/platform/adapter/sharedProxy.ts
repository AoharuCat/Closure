/**
 * Cross-platform proxy parsing, `NO_PROXY` matching (including bare & bracketed IPv6),
 * URL sanitization, loopback port probing, and CLI proxy env construction — ZERO Electron imports.
 */

import net from 'node:net';
import type { ResolvedSystemProxyInfo, SystemProxyProtocol } from './types';

const MAX_PROXY_URL_LENGTH = 512;
const DEFAULT_LOOPBACK_PROBE_TIMEOUT_MS = 200;

export interface SanitizedProxyEndpoint {
  readonly url: string;
  readonly protocol: SystemProxyProtocol;
  readonly host: string;
  readonly port: number;
}

export function sanitizeProxyUrl(raw: string | undefined): SanitizedProxyEndpoint | undefined {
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

export function splitNoProxy(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !/[\0\r\n]/.test(entry));
}

/**
 * Matches a hostname against `NO_PROXY` entries, including bare IPv6 (`::1`),
 * bracketed IPv6 (`[::1]`, `[::1]:11434`), `host:port`, `.domain`, `*.domain`, and `*`.
 */
export function matchesNoProxyHost(targetHostname: string, noProxy: readonly string[]): boolean {
  const host = targetHostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || noProxy.length === 0) return false;
  for (const rawPattern of noProxy) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === '*') return true;
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(pattern);
    const singleColonPort = !bracketed ? /^([^:]+):\d+$/.exec(pattern) : null;
    const patternHost = bracketed ? bracketed[1]! : singleColonPort ? singleColonPort[1]! : pattern;
    if (!patternHost) continue;
    if (patternHost === host) return true;
    if (patternHost.startsWith('*.')) {
      const suffix = patternHost.slice(1);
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
 * Parses Chromium/Electron `session.resolveProxy()` output
 * (e.g. `"PROXY 127.0.0.1:7890; DIRECT"`, `"HTTPS proxy.local:8443"`, `"SOCKS5 [::1]:1080"`).
 */
export function parseElectronResolveProxyResult(
  raw: string | undefined,
): SanitizedProxyEndpoint | undefined {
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

export function resolveEnvProxyForUrl(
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

export function isLoopbackHost(host: string): boolean {
  const lower = host.replace(/^\[|\]$/g, '').toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

export function probeLoopbackTcpPort(
  host: string,
  port: number,
  timeoutMs = DEFAULT_LOOPBACK_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (!isLoopbackHost(host)) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const connectHost =
      host.toLowerCase() === 'localhost' ? '127.0.0.1' : host.replace(/^\[|\]$/g, '');
    const socket = net.createConnection({ host: connectHost, port });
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

function hasEnvVarCaseInsensitive(env: NodeJS.ProcessEnv, upperKey: string): boolean {
  const lowerKey = upperKey.toLowerCase();
  return Boolean(env[upperKey]?.trim() || env[lowerKey]?.trim());
}

/**
 * Builds proxy environment variables for child CLI/MCP processes without overriding
 * any proxy variable already configured in `baseEnv`.
 */
export function buildCliProxyEnvOverlay(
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

export function buildMergedCliProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  proxyInfo: ResolvedSystemProxyInfo | undefined,
): NodeJS.ProcessEnv {
  return { ...baseEnv, ...buildCliProxyEnvOverlay(baseEnv, proxyInfo) };
}

export function isolateTmpDirInEnv(dirPath: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  if (dirPath && dirPath.trim()) {
    next.TMPDIR = dirPath;
    next.TEMP = dirPath;
    next.TMP = dirPath;
  }
  return next;
}

export function parseHttpTargetUrl(targetUrl: string): URL | undefined {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const EXTERNAL_URL_CONTROL_RE = /[\u0000-\u001f\u007f]/;

export function validateSafeExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    EXTERNAL_URL_CONTROL_RE.test(trimmed) ||
    trimmed.includes('"')
  ) {
    throw new Error('unsafe-external-url');
  }
  const parsed = new URL(trimmed);
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`disallowed-external-protocol:${parsed.protocol}`);
  }
  return parsed.href;
}

export function buildExternalOpenCommandForPlatform(
  safeUrl: string,
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  if (platform === 'win32') {
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', safeUrl] };
  }
  if (platform === 'darwin') {
    return { command: 'open', args: ['--', safeUrl] };
  }
  return { command: 'xdg-open', args: [safeUrl] };
}
