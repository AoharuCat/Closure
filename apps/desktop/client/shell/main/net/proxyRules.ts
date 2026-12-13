import type { ResearchNetConfig, ResearchProxyProtocolMode } from '@closure/shared-contracts';

/** Always-bypassed loopback hosts so local probes (SearXNG, Ollama, MinerU, OAuth callbacks) never traverse proxies. */
export const DEFAULT_LOOPBACK_PROXY_BYPASS = 'localhost,127.0.0.1,::1';
const DEFAULT_LOOPBACK_ENTRIES = ['localhost', '127.0.0.1', '::1'] as const;
const MAX_PROXY_URL_LENGTH = 512;
const MAX_PAC_URL_LENGTH = 2048;

export type NormalizedProxyProtocol =
  | 'http:'
  | 'https:'
  | 'socks4:'
  | 'socks4a:'
  | 'socks5:'
  | 'socks5h:';

export interface ParsedProxyEndpoint {
  /** Canonical protocol (`socks:` normalized to `socks5:`). */
  readonly protocol: NormalizedProxyProtocol;
  /** Unbracketed hostname (IPv6 without `[]`). */
  readonly host: string;
  /** Authority-formatted host (`[::1]` for IPv6, bare otherwise). */
  readonly authorityHost: string;
  /** Numeric port (1..65535). */
  readonly port: number;
  /** Credential-free normalized URL (`<protocol>//<authorityHost>:<port>`). */
  readonly sanitizedUrl: string;
  /** Chromium `setProxy` compatible URL (`socks5h:` -> `socks5:`, `socks4a:` -> `socks4:`). */
  readonly chromiumUrl: string;
  /** Optional embedded username extracted from URL userinfo (never persisted in URL). */
  readonly embeddedUsername?: string;
  /** Optional embedded password extracted from URL userinfo (never persisted in plaintext). */
  readonly embeddedPassword?: string;
  /** True for `socks5:` / `socks5h:` (supports RFC 1929 auth via local bridge). */
  readonly isSocks5: boolean;
  /** True for `http:` / `https:` (supports HTTP 407 auth & undici ProxyAgent). */
  readonly isHttpLike: boolean;
}

export interface HttpProxyAuthTarget {
  readonly host: string;
  readonly port: number;
}

export interface ChromiumProxyConfigLike {
  readonly mode?: 'direct' | 'auto_detect' | 'pac_script' | 'fixed_servers' | 'system';
  readonly pacScript?: string;
  readonly proxyRules?: string;
  readonly proxyBypassRules?: string;
}

export interface ChromiumProxyPlan {
  readonly mode: 'system' | 'custom' | 'pac' | 'off';
  readonly electronProxyConfig: ChromiumProxyConfigLike;
  /** HTTP/HTTPS proxy host:port targets eligible for 407 `login` credential injection. */
  readonly httpAuthTargets: readonly HttpProxyAuthTarget[];
  /** SOCKS5/5h upstream endpoints that require a local RFC 1929 auth bridge when credentials are set. */
  readonly socks5AuthUpstreams: readonly ParsedProxyEndpoint[];
  /** Human-readable sanitized summary (zero credentials) for diagnostics / test results. */
  readonly displaySummary: string;
}

export interface ExtractedProxyConfigResult {
  readonly sanitizedConfig: ResearchNetConfig;
  readonly extractedUsername?: string;
  readonly extractedPassword?: string;
}

export interface ResolvedTargetProxy {
  readonly mode: 'direct' | 'system' | 'pac' | 'proxy';
  readonly endpoint?: ParsedProxyEndpoint;
  readonly pacUrl?: string;
  readonly bypassed?: boolean;
}

const PROTOCOL_NORMALIZATION_MAP: Readonly<Record<string, NormalizedProxyProtocol>> = {
  'http:': 'http:',
  'https:': 'https:',
  'socks:': 'socks5:',
  'socks4:': 'socks4:',
  'socks4a:': 'socks4a:',
  'socks5:': 'socks5:',
  'socks5h:': 'socks5h:',
};

function safeDecodeUserInfo(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function defaultPortForProtocol(protocol: NormalizedProxyProtocol): number {
  if (protocol === 'https:') return 443;
  if (protocol === 'http:') return 80;
  return 1080;
}

function toChromiumProtocol(
  protocol: NormalizedProxyProtocol,
): 'http:' | 'https:' | 'socks4:' | 'socks5:' {
  if (protocol === 'socks5h:') return 'socks5:';
  if (protocol === 'socks4a:') return 'socks4:';
  return protocol;
}

/**
 * Parses and normalizes a proxy endpoint string across all supported protocols:
 * `http://`, `https://`, `socks4://`, `socks4a://`, `socks5://`, `socks5h://`,
 * bare `socks://` (normalized to `socks5://`), or bare `host:port` (normalized to `http://`).
 *
 * Extracts any embedded `user:pass@` safely without leaving credentials in `sanitizedUrl` or `chromiumUrl`.
 */
export function parseProxyEndpoint(raw: string | undefined): ParsedProxyEndpoint | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PROXY_URL_LENGTH || /[\0\r\n\s]/.test(trimmed)) {
    return undefined;
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }

  const normalizedProtocol = PROTOCOL_NORMALIZATION_MAP[parsed.protocol.toLowerCase()];
  if (!normalizedProtocol) return undefined;
  if (!parsed.hostname || parsed.search || parsed.hash) return undefined;
  if (parsed.pathname && parsed.pathname !== '/') return undefined;
  if (!hasScheme && !parsed.port) return undefined;

  const port = parsed.port ? Number(parsed.port) : defaultPortForProtocol(normalizedProtocol);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return undefined;
  const authorityHost = host.includes(':') ? `[${host}]` : host;
  const chromiumProtocol = toChromiumProtocol(normalizedProtocol);

  const embeddedUsername = parsed.username ? safeDecodeUserInfo(parsed.username) : undefined;
  const embeddedPassword = parsed.password ? safeDecodeUserInfo(parsed.password) : undefined;

  return {
    protocol: normalizedProtocol,
    host,
    authorityHost,
    port,
    sanitizedUrl: `${normalizedProtocol}//${authorityHost}:${port}`,
    chromiumUrl: `${chromiumProtocol}//${authorityHost}:${port}`,
    ...(embeddedUsername !== undefined ? { embeddedUsername } : {}),
    ...(embeddedPassword !== undefined ? { embeddedPassword } : {}),
    isSocks5: normalizedProtocol === 'socks5:' || normalizedProtocol === 'socks5h:',
    isHttpLike: normalizedProtocol === 'http:' || normalizedProtocol === 'https:',
  };
}

/** Returns a credential-free normalized proxy URL or `undefined` if invalid. */
export function sanitizeProxyUrlForDisplay(raw: string | undefined): string | undefined {
  return parseProxyEndpoint(raw)?.sanitizedUrl;
}

/** Validates and sanitizes a PAC script URL (`http:` or `https:` only, stripping embedded credentials). */
export function sanitizeProxyPacUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PAC_URL_LENGTH || /[\0\r\n\s]/.test(trimmed)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (!parsed.hostname) return undefined;
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

/** Splits and deduplicates bypass host entries, always prepending loopback hosts. */
export function parseProxyBypassList(customBypass?: string): string[] {
  const seen = new Set<string>(DEFAULT_LOOPBACK_ENTRIES);
  const result: string[] = [...DEFAULT_LOOPBACK_ENTRIES];
  if (customBypass) {
    for (const rawEntry of customBypass.split(/[\s,;]+/)) {
      const entry = rawEntry.trim();
      if (!entry || /[\0\r\n]/.test(entry)) continue;
      const key = entry.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        result.push(entry);
      }
    }
  }
  return result;
}

/** Builds Chromium `proxyBypassRules` string, always keeping `localhost,127.0.0.1,::1` first. */
export function buildChromiumProxyBypassRules(customBypass?: string): string {
  return parseProxyBypassList(customBypass).join(',');
}

/** Checks whether `hostname` matches a proxy bypass / NO_PROXY entry list (IPv6-safe). */
export function matchesProxyBypassHost(hostname: string, bypassList: readonly string[]): boolean {
  const host = hostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (!host) return false;
  for (const rawPattern of bypassList) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === '*') return true;
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(pattern);
    const singleColonPort = !bracketed ? /^([^:]+):\d+$/.exec(pattern) : null;
    const pHost = bracketed ? bracketed[1]! : singleColonPort ? singleColonPort[1]! : pattern;
    if (!pHost) continue;
    if (pHost === host) return true;
    if (pHost === '127.0.0.1' && /^127(?:\.\d{1,3}){3}$/.test(host)) return true;
    if (pHost === '::1' && (host === '::1' || host === '0:0:0:0:0:0:0:1')) return true;
    if (pHost.startsWith('*.')) {
      const suffix = pHost.slice(1);
      if (host.endsWith(suffix) || host === suffix.slice(1)) return true;
    } else if (pHost.startsWith('.')) {
      if (host.endsWith(pHost) || host === pHost.slice(1)) return true;
    } else if (host.endsWith(`.${pHost}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Strips any embedded `user:pass@` credentials from proxy URLs in `config`
 * so URLs written to `research-net.yaml` or returned in DTOs are always clean.
 * Extracted credentials are returned separately for `StrictSecretVault` storage.
 */
export function extractAndSanitizeProxyConfig(
  config: ResearchNetConfig,
): ExtractedProxyConfigResult {
  let extractedUsername: string | undefined;
  let extractedPassword: string | undefined;

  const sanitizeField = (raw: string | undefined): string | undefined => {
    if (!raw?.trim()) return undefined;
    const parsed = parseProxyEndpoint(raw);
    if (!parsed) return undefined;
    if (parsed.embeddedUsername !== undefined && extractedUsername === undefined) {
      extractedUsername = parsed.embeddedUsername;
    }
    if (parsed.embeddedPassword !== undefined && extractedPassword === undefined) {
      extractedPassword = parsed.embeddedPassword;
    }
    return parsed.sanitizedUrl;
  };

  const proxyUrl = sanitizeField(config.proxyUrl);
  const proxyHttpUrl = sanitizeField(config.proxyHttpUrl);
  const proxyHttpsUrl = sanitizeField(config.proxyHttpsUrl);
  const proxySocksUrl = sanitizeField(config.proxySocksUrl);
  const proxyPacUrl = sanitizeProxyPacUrl(config.proxyPacUrl);

  const explicitUsername =
    config.proxyUsername !== undefined ? config.proxyUsername.trim() : undefined;
  const effectiveUsername =
    explicitUsername !== undefined ? explicitUsername || undefined : extractedUsername;

  const protocolMode: ResearchProxyProtocolMode | undefined = config.proxyProtocolMode;
  const sanitizedConfig: ResearchNetConfig = {
    proxyMode: config.proxyMode,
    ...(protocolMode ? { proxyProtocolMode: protocolMode } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(proxyHttpUrl ? { proxyHttpUrl } : {}),
    ...(proxyHttpsUrl ? { proxyHttpsUrl } : {}),
    ...(proxySocksUrl ? { proxySocksUrl } : {}),
    ...(proxyPacUrl ? { proxyPacUrl } : {}),
    ...(config.proxyBypass?.trim() ? { proxyBypass: config.proxyBypass.trim() } : {}),
    ...(effectiveUsername ? { proxyUsername: effectiveUsername } : {}),
  };

  return {
    sanitizedConfig,
    ...(extractedUsername !== undefined ? { extractedUsername } : {}),
    ...(extractedPassword !== undefined ? { extractedPassword } : {}),
  };
}

/**
 * Builds the Chromium `session.setProxy` plan from an app proxy configuration.
 *
 * - Maps `socks5h://` -> `socks5://` and `socks4a://` -> `socks4://` for Chromium.
 * - Supports `unified` and `per_protocol` (`http=...;https=...;socks=...`) server rules.
 * - Replaces authenticated SOCKS5 upstreams with local loopback bridge URLs from `socks5BridgeMap` when present.
 * - Always preserves `localhost,127.0.0.1,::1` in `proxyBypassRules`.
 */
export function buildChromiumProxyPlan(
  config: ResearchNetConfig,
  options: {
    readonly hasCredentials?: boolean;
    readonly socks5BridgeMap?: ReadonlyMap<string, string>;
  } = {},
): ChromiumProxyPlan {
  if (config.proxyMode === 'off') {
    return {
      mode: 'off',
      electronProxyConfig: { mode: 'direct' },
      httpAuthTargets: [],
      socks5AuthUpstreams: [],
      displaySummary: 'DIRECT',
    };
  }

  if (config.proxyMode === 'pac') {
    const pacUrl = sanitizeProxyPacUrl(config.proxyPacUrl);
    if (!pacUrl) {
      return {
        mode: 'system',
        electronProxyConfig: { mode: 'system' },
        httpAuthTargets: [],
        socks5AuthUpstreams: [],
        displaySummary: 'SYSTEM',
      };
    }
    return {
      mode: 'pac',
      electronProxyConfig: {
        mode: 'pac_script',
        pacScript: pacUrl,
        proxyBypassRules: buildChromiumProxyBypassRules(config.proxyBypass),
      },
      httpAuthTargets: [],
      socks5AuthUpstreams: [],
      displaySummary: `PAC ${pacUrl}`,
    };
  }

  if (config.proxyMode === 'custom') {
    const hasCredentials = options.hasCredentials === true;
    const bridgeMap = options.socks5BridgeMap;
    const httpAuthTargets: HttpProxyAuthTarget[] = [];
    const seenHttpTargets = new Set<string>();
    const socks5AuthUpstreams: ParsedProxyEndpoint[] = [];
    const seenSocks5 = new Set<string>();

    const registerEndpoint = (ep: ParsedProxyEndpoint): string => {
      if (ep.isHttpLike) {
        const key = `${ep.host}:${ep.port}`;
        if (!seenHttpTargets.has(key)) {
          seenHttpTargets.add(key);
          httpAuthTargets.push({ host: ep.host, port: ep.port });
        }
      }
      if (ep.isSocks5 && hasCredentials) {
        if (!seenSocks5.has(ep.sanitizedUrl)) {
          seenSocks5.add(ep.sanitizedUrl);
          socks5AuthUpstreams.push(ep);
        }
        const bridged = bridgeMap?.get(ep.sanitizedUrl);
        if (bridged) return bridged;
      }
      return ep.chromiumUrl;
    };

    const protocolMode = config.proxyProtocolMode ?? 'unified';
    const proxyBypassRules = buildChromiumProxyBypassRules(config.proxyBypass);

    if (protocolMode === 'per_protocol') {
      const rules: string[] = [];
      const displayParts: string[] = [];
      const httpEp = parseProxyEndpoint(config.proxyHttpUrl);
      const httpsEp = parseProxyEndpoint(config.proxyHttpsUrl);
      const socksEp = parseProxyEndpoint(config.proxySocksUrl);
      if (httpEp) {
        rules.push(`http=${registerEndpoint(httpEp)}`);
        displayParts.push(`http=${httpEp.sanitizedUrl}`);
      }
      if (httpsEp) {
        rules.push(`https=${registerEndpoint(httpsEp)}`);
        displayParts.push(`https=${httpsEp.sanitizedUrl}`);
      }
      if (socksEp) {
        rules.push(`socks=${registerEndpoint(socksEp)}`);
        displayParts.push(`socks=${socksEp.sanitizedUrl}`);
      }
      if (rules.length > 0) {
        return {
          mode: 'custom',
          electronProxyConfig: {
            mode: 'fixed_servers',
            proxyRules: rules.join(';'),
            proxyBypassRules,
          },
          httpAuthTargets,
          socks5AuthUpstreams,
          displaySummary: displayParts.join('; '),
        };
      }
    } else {
      const unifiedEp = parseProxyEndpoint(config.proxyUrl);
      if (unifiedEp) {
        const effectiveUrl = registerEndpoint(unifiedEp);
        return {
          mode: 'custom',
          electronProxyConfig: {
            mode: 'fixed_servers',
            proxyRules: effectiveUrl,
            proxyBypassRules,
          },
          httpAuthTargets,
          socks5AuthUpstreams,
          displaySummary: unifiedEp.sanitizedUrl,
        };
      }
    }
  }

  return {
    mode: 'system',
    electronProxyConfig: { mode: 'system' },
    httpAuthTargets: [],
    socks5AuthUpstreams: [],
    displaySummary: 'SYSTEM',
  };
}

/**
 * Resolves the effective proxy endpoint for a specific outbound HTTP(S) target URL
 * according to the app proxy configuration (preserving original scheme such as `socks5h://` / `socks4a://`).
 */
export function resolveProxyEndpointForTarget(
  config: ResearchNetConfig,
  targetUrl: string,
): ResolvedTargetProxy {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return { mode: 'direct' };
  }

  if (config.proxyMode === 'off') {
    return { mode: 'direct' };
  }

  const bypassList = parseProxyBypassList(config.proxyBypass);
  if (matchesProxyBypassHost(parsedTarget.hostname, bypassList)) {
    return { mode: 'direct', bypassed: true };
  }

  if (config.proxyMode === 'pac') {
    const pacUrl = sanitizeProxyPacUrl(config.proxyPacUrl);
    return pacUrl ? { mode: 'pac', pacUrl } : { mode: 'system' };
  }

  if (config.proxyMode === 'custom') {
    const protocolMode = config.proxyProtocolMode ?? 'unified';
    if (protocolMode === 'per_protocol') {
      const httpEp = parseProxyEndpoint(config.proxyHttpUrl);
      const httpsEp = parseProxyEndpoint(config.proxyHttpsUrl);
      const socksEp = parseProxyEndpoint(config.proxySocksUrl);
      const picked =
        parsedTarget.protocol === 'https:'
          ? (httpsEp ?? socksEp ?? httpEp)
          : (httpEp ?? socksEp ?? httpsEp);
      if (picked) {
        return { mode: 'proxy', endpoint: picked };
      }
      return { mode: 'direct' };
    }
    const unifiedEp = parseProxyEndpoint(config.proxyUrl);
    if (unifiedEp) {
      return { mode: 'proxy', endpoint: unifiedEp };
    }
    return { mode: 'direct' };
  }

  return { mode: 'system' };
}

/**
 * Formats an endpoint URL with optional credentials for child CLI tools (e.g. `yt-dlp`)
 * or returns the local loopback bridge URL when one is active for authenticated SOCKS5.
 */
export function formatProxyUrlForChildProcess(
  endpoint: ParsedProxyEndpoint,
  options: {
    readonly username?: string;
    readonly password?: string;
    readonly socks5BridgeLocalUrl?: string;
  } = {},
): string {
  if (endpoint.isSocks5 && options.socks5BridgeLocalUrl) {
    // Preserve remote-DNS semantics (`socks5h://`) for curl/yt-dlp when routing through local bridge.
    if (endpoint.protocol === 'socks5h:') {
      return options.socks5BridgeLocalUrl.replace(/^socks5:\/\//i, 'socks5h://');
    }
    return options.socks5BridgeLocalUrl;
  }
  const user = options.username?.trim();
  const pass = options.password;
  if (user || pass) {
    const encUser = encodeURIComponent(user ?? '');
    const encPass = pass !== undefined ? `:${encodeURIComponent(pass)}` : '';
    return `${endpoint.protocol}//${encUser}${encPass}@${endpoint.authorityHost}:${endpoint.port}`;
  }
  return endpoint.sanitizedUrl;
}

/** Deletes all standard proxy env vars (both upper and lower case) for strict direct (`off`) mode. */
export function clearProxyEnvVars(env: NodeJS.ProcessEnv): void {
  for (const key of [
    'HTTP_PROXY',
    'http_proxy',
    'HTTPS_PROXY',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
  ]) {
    delete env[key];
  }
}

/**
 * Parses Electron `session.resolveProxy()` output across all Chromium directives
 * (`PROXY`, `HTTP`, `HTTPS`, `SOCKS`, `SOCKS4`, `SOCKS5`, `DIRECT`).
 * Returns a sanitized credential-free proxy URL or `undefined` when direct/empty.
 */
export function parseElectronProxyString(raw: string | undefined): ParsedProxyEndpoint | undefined {
  if (!raw) return undefined;
  const directives = raw
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const directive of directives) {
    if (directive.toUpperCase() === 'DIRECT') return undefined;
    const match = /^(PROXY|HTTP|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+(\S+)$/i.exec(directive);
    if (!match) continue;
    const kind = match[1]!.toUpperCase();
    const target = match[2]!;
    const scheme: NormalizedProxyProtocol =
      kind === 'HTTPS'
        ? 'https:'
        : kind === 'SOCKS4'
          ? 'socks4:'
          : kind === 'SOCKS' || kind === 'SOCKS5'
            ? 'socks5:'
            : 'http:';
    const parsed = parseProxyEndpoint(`${scheme}//${target}`);
    if (parsed) return parsed;
  }
  return undefined;
}
