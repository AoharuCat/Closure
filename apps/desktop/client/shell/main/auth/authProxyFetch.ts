import { resolveProxyDispatcherForUrl } from '@closure/model-protocols';
import {
  resolveAuthProxySystemFetch,
  runWithAuthProxyIdleTimeout,
  splitNoProxy,
  withAuthProxyDirectInit,
} from './authProxyIdleTimeout';
import {
  parseElectronProxyString,
  parseProxyEndpoint,
  resolveProxyEndpointForTarget,
  type NormalizedProxyProtocol,
} from '@closure/shell-core/net/proxyRules';
import { matchesNoProxyHost } from '@closure/shell-core/platform/adapter/sharedProxy';
import { resolveDarwinSystemProxy as resolveMacosSystemProxy } from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import { resolveLinuxSystemProxy } from '@closure/shell-core/platform/adapter/linux/shellAndProxy';
import type { ResearchNetConfig } from '@closure/shared-contracts';

export { runWithAuthProxyIdleTimeout };

export type AuthProxyErrorCode =
  'invalid-url' | 'insecure-protocol' | 'invalid-proxy' | 'network-failed';

/**
 * Sanitized auth transport error. Never embeds tokens, request bodies, query
 * strings, proxy credentials, or raw upstream causes.
 */
export class AuthProxyError extends Error {
  readonly code: AuthProxyErrorCode;

  constructor(code: AuthProxyErrorCode, message: string) {
    super(message);
    this.name = 'AuthProxyError';
    this.code = code;
  }
}

export type AuthProxySource =
  | 'loopback-bypass'
  | 'app-off'
  | 'app-custom'
  | 'app-pac'
  | 'electron-session'
  | 'macos-system'
  | 'linux-system'
  | 'env'
  | 'no-proxy'
  | 'custom-resolver'
  | 'none';

export type AuthProxyResolution =
  | { readonly mode: 'direct'; readonly source: AuthProxySource }
  | {
      readonly mode: 'system-fetch';
      readonly proxyUrl?: string;
      readonly source: AuthProxySource;
    }
  | {
      readonly mode: 'proxy';
      readonly proxyUrl: string;
      readonly source: AuthProxySource;
    };

export type AuthAppProxyConfig = Pick<
  ResearchNetConfig,
  | 'proxyMode'
  | 'proxyProtocolMode'
  | 'proxyUrl'
  | 'proxyHttpUrl'
  | 'proxyHttpsUrl'
  | 'proxySocksUrl'
  | 'proxyPacUrl'
  | 'proxyBypass'
  | 'proxyUsername'
>;

export interface AuthProxyFetchOptions {
  /** Underlying fetch for proxy-dispatched or direct Node requests (test seam). */
  readonly baseFetch?: typeof globalThis.fetch;
  /** Electron systemFetch override (test seam). */
  readonly systemFetch?: typeof globalThis.fetch;
  /** Explicit proxy resolver override (test seam). */
  readonly resolveProxy?: (
    targetUrl: string,
  ) =>
    | Promise<AuthProxyResolution | string | null | undefined>
    | AuthProxyResolution
    | string
    | null
    | undefined;
  /** Override reading app-level explicit proxy settings (defaults to `readResearchNetConfig`). */
  readonly readAppProxyConfig?: () => AuthAppProxyConfig | undefined;
  /** Override reading app-level proxy password from vault (defaults to `readStoredProxyPasswordInternal`). */
  readonly readAppProxyPassword?: () => string | undefined;
  /** Override Electron `session.defaultSession.resolveProxy(url)`. */
  readonly resolveElectronProxy?: (targetUrl: string) => Promise<string | undefined>;
  /** Override macOS `resolveMacosSystemProxy(url)` probe. */
  readonly resolveMacosProxy?: (targetUrl: string) => Promise<{ readonly url: string } | undefined>;
  /** Override Linux `detectLinuxSystemProxyUrl()` probe. */
  readonly resolveLinuxProxy?: () => Promise<string | undefined>;
  /** Environment variables map (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Target OS platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Optional default request timeout in ms (combined with caller `init.signal`). */
  readonly timeoutMs?: number;
  /** Enforce HTTPS-only target URLs (default: `true`). */
  readonly requireHttps?: boolean;
}

/** Returns `origin + pathname` only, stripping credentials, query strings, and fragments. */
export function sanitizeAuthUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'invalid-url';
  }
}

/** Returns true for loopback hosts (`127.0.0.1`, `127.x.x.x`, `localhost`, `*.localhost`, `::1`). */
export function isAuthLoopbackHost(hostname: string): boolean {
  const n = hostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (!n) return false;
  if (n === 'localhost' || n.endsWith('.localhost') || n === '::1' || n === '0:0:0:0:0:0:0:1')
    return true;
  return (
    /^127(?:\.\d{1,3}){3}$/.test(n) && n.split('.').every((o) => Number(o) >= 0 && Number(o) <= 255)
  );
}

function sanitizeProxyUrl(raw: string | undefined):
  | {
      readonly url: string;
      readonly protocol: NormalizedProxyProtocol;
    }
  | undefined {
  const parsed = parseProxyEndpoint(raw);
  if (!parsed) return undefined;
  if (parsed.embeddedUsername !== undefined || parsed.embeddedPassword !== undefined) {
    return undefined;
  }
  return {
    url: parsed.sanitizedUrl,
    protocol: parsed.protocol,
  };
}

async function defaultReadAppProxyConfig(): Promise<AuthAppProxyConfig | undefined> {
  try {
    const mod = await import('../config/userPreferencesStore');
    if (typeof mod.readResearchNetConfig === 'function') {
      return mod.readResearchNetConfig();
    }
  } catch {
    // Non-Electron or mocked unit test context without configIpc
  }
  return undefined;
}

async function defaultReadAppProxyPassword(): Promise<string | undefined> {
  try {
    const mod = await import('../config/userPreferencesStore');
    if (typeof mod.readStoredProxyPasswordInternal === 'function') {
      return mod.readStoredProxyPasswordInternal();
    }
  } catch {
    // Non-Electron or mocked unit test context
  }
  return undefined;
}

async function defaultResolveElectronProxy(targetUrl: string): Promise<string | undefined> {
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
    // Electron session unavailable in non-Electron Node or before app ready
  }
  return undefined;
}

function parseTargetUrl(input: RequestInfo | URL, requireHttps: boolean): URL {
  const raw =
    input instanceof URL
      ? input.href
      : typeof Request !== 'undefined' && input instanceof Request
        ? input.url
        : String(input);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AuthProxyError('invalid-url', 'Invalid authentication request URL.');
  }
  if (parsed.username || parsed.password) {
    throw new AuthProxyError(
      'invalid-url',
      'Authentication request URL must not contain embedded credentials.',
    );
  }
  if (requireHttps) {
    if (parsed.protocol !== 'https:') {
      throw new AuthProxyError(
        'insecure-protocol',
        'Authentication request requires an HTTPS URL.',
      );
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AuthProxyError(
      'insecure-protocol',
      'Authentication request requires an HTTP or HTTPS URL.',
    );
  }
  return parsed;
}

/**
 * Resolves the outbound proxy decision for an authentication endpoint in strict priority order:
 * 0. Loopback (`127.0.0.1` / `localhost` / `::1`) always bypasses proxies;
 * 1. App explicit proxy configuration (`custom` / `off` / `system`);
 * 2. OS system proxy (Electron `session.resolveProxy` / macOS `resolveMacosSystemProxy` / Linux `detectLinuxSystemProxyUrl`);
 * 3. Environment variables (`HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY`, strictly honoring `NO_PROXY`).
 */
export async function resolveAuthProxy(
  targetUrl: string,
  options: AuthProxyFetchOptions = {},
): Promise<AuthProxyResolution> {
  const parsedTarget = parseTargetUrl(targetUrl, options.requireHttps ?? true);

  // 0. Loopback endpoints never traverse an outbound proxy.
  if (isAuthLoopbackHost(parsedTarget.hostname)) {
    return { mode: 'direct', source: 'loopback-bypass' };
  }

  // Test/caller custom proxy resolver hook.
  if (options.resolveProxy) {
    const custom = await options.resolveProxy(parsedTarget.href);
    if (custom === undefined || custom === null) {
      return { mode: 'direct', source: 'custom-resolver' };
    }
    if (typeof custom === 'string') {
      const sanitized = sanitizeProxyUrl(custom);
      if (!sanitized) {
        throw new AuthProxyError('invalid-proxy', 'Invalid authentication proxy configuration.');
      }
      return { mode: 'proxy', proxyUrl: sanitized.url, source: 'custom-resolver' };
    }
    if (custom.mode === 'proxy') {
      const sanitized = sanitizeProxyUrl(custom.proxyUrl);
      if (!sanitized) {
        throw new AuthProxyError('invalid-proxy', 'Invalid authentication proxy configuration.');
      }
      return { mode: 'proxy', proxyUrl: sanitized.url, source: custom.source };
    }
    return custom;
  }

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isDefaultVitest = Boolean(process.env.VITEST) && !options.platform;
  const envNoProxy = splitNoProxy(env.NO_PROXY ?? env.no_proxy);

  // 1. App explicit proxy settings (`proxyMode: 'off' | 'custom' | 'system'`).
  const appConfig = options.readAppProxyConfig
    ? options.readAppProxyConfig()
    : isDefaultVitest
      ? undefined
      : await defaultReadAppProxyConfig();

  if (appConfig?.proxyMode === 'off') {
    return { mode: 'direct', source: 'app-off' };
  }
  if (appConfig?.proxyMode === 'pac' && appConfig.proxyPacUrl?.trim()) {
    const bypass = [...new Set([...splitNoProxy(appConfig.proxyBypass), ...envNoProxy])];
    if (matchesNoProxyHost(parsedTarget.hostname, bypass)) {
      return { mode: 'direct', source: 'no-proxy' };
    }
    return { mode: 'system-fetch', source: 'app-pac' };
  }
  if (appConfig?.proxyMode === 'custom') {
    const bypass = [...new Set([...splitNoProxy(appConfig.proxyBypass), ...envNoProxy])];
    if (matchesNoProxyHost(parsedTarget.hostname, bypass)) {
      return { mode: 'direct', source: 'no-proxy' };
    }
    const targetProxy = resolveProxyEndpointForTarget(appConfig, parsedTarget.href);
    if (targetProxy.mode === 'proxy' && targetProxy.endpoint) {
      return { mode: 'proxy', proxyUrl: targetProxy.endpoint.sanitizedUrl, source: 'app-custom' };
    }
  }

  // 2. OS system proxy: Electron session -> macOS scutil -> Linux KDE/GNOME/login-shell.
  const electronRaw = options.resolveElectronProxy
    ? await options.resolveElectronProxy(parsedTarget.href).catch(() => undefined)
    : isDefaultVitest
      ? undefined
      : await defaultResolveElectronProxy(parsedTarget.href);

  if (electronRaw !== undefined) {
    const parsedElectron = parseElectronProxyString(electronRaw);
    if (parsedElectron) {
      return {
        mode: 'system-fetch',
        proxyUrl: parsedElectron.sanitizedUrl,
        source: 'electron-session',
      };
    }
  }

  if (options.resolveMacosProxy || (platform === 'darwin' && !isDefaultVitest)) {
    const macProxy = await (
      options.resolveMacosProxy ??
      ((url: string) =>
        platform === 'darwin'
          ? resolveMacosSystemProxy(url, { skipEnv: true, env })
          : Promise.resolve(undefined))
    )(parsedTarget.href).catch(() => undefined);
    const sanitized = sanitizeProxyUrl(macProxy?.url);
    if (sanitized) {
      return { mode: 'proxy', proxyUrl: sanitized.url, source: 'macos-system' };
    }
  }

  if (options.resolveLinuxProxy || (platform === 'linux' && !isDefaultVitest)) {
    if (matchesNoProxyHost(parsedTarget.hostname, envNoProxy)) {
      return { mode: 'direct', source: 'no-proxy' };
    }
    const linuxRaw = await (
      options.resolveLinuxProxy ??
      (async () =>
        (await resolveLinuxSystemProxy('https://api.openai.com', { skipEnv: true, env }))?.url)
    )().catch(() => undefined);
    const sanitized = sanitizeProxyUrl(linuxRaw);
    if (sanitized) {
      return { mode: 'proxy', proxyUrl: sanitized.url, source: 'linux-system' };
    }
  }

  // 3. Environment variables (`HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY`), respecting `NO_PROXY`.
  if (matchesNoProxyHost(parsedTarget.hostname, envNoProxy)) {
    return { mode: 'direct', source: 'no-proxy' };
  }
  const envCandidates =
    parsedTarget.protocol === 'https:'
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

  for (const raw of envCandidates) {
    const sanitized = sanitizeProxyUrl(raw);
    if (sanitized) {
      return { mode: 'proxy', proxyUrl: sanitized.url, source: 'env' };
    }
  }

  return { mode: 'direct', source: 'none' };
}

function buildCleanFetchInit(
  init: RequestInit | undefined,
  signal: AbortSignal | undefined,
): RequestInit {
  const clean: RequestInit = {};
  if (init) {
    if (init.method !== undefined) clean.method = init.method;
    if (init.headers !== undefined) clean.headers = init.headers;
    if (init.body !== undefined) clean.body = init.body;
    if (init.redirect !== undefined) clean.redirect = init.redirect;
    if (init.cache !== undefined) clean.cache = init.cache;
    if (init.credentials !== undefined) clean.credentials = init.credentials;
    if (init.integrity !== undefined) clean.integrity = init.integrity;
    if (init.keepalive !== undefined) clean.keepalive = init.keepalive;
    if (init.mode !== undefined) clean.mode = init.mode;
    if (init.referrer !== undefined) clean.referrer = init.referrer;
    if (init.referrerPolicy !== undefined) clean.referrerPolicy = init.referrerPolicy;
    if ('duplex' in init && (init as { duplex?: unknown }).duplex !== undefined) {
      (clean as { duplex?: unknown }).duplex = (init as { duplex?: unknown }).duplex;
    }
  }
  if (signal) {
    clean.signal = signal;
  }
  return clean;
}

function isAbortLikeError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  if (
    error instanceof DOMException &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  ) {
    return true;
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  return false;
}

/**
 * Creates a controlled, proxy-aware `fetch` implementation for main-process
 * authentication flows (Vertex ADC, ChatGPT OAuth, OpenRouter PKCE/models).
 *
 * Enforces HTTPS validation, preserves caller `redirect` (e.g. `'error'`) and
 * `signal`/timeout semantics, honors `NO_PROXY` + loopback exclusion, and strips
 * raw upstream transport errors so credentials never leak.
 */
export function createAuthProxyAwareFetch(
  options: AuthProxyFetchOptions = {},
): typeof globalThis.fetch {
  const requireHttps = options.requireHttps ?? true;

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const parsedTarget = parseTargetUrl(input, requireHttps);
    const callerSignal =
      init?.signal ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
    const effectiveSignal =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? callerSignal
          ? AbortSignal.any([callerSignal, AbortSignal.timeout(Math.ceil(options.timeoutMs))])
          : AbortSignal.timeout(Math.ceil(options.timeoutMs))
        : callerSignal;

    if (effectiveSignal?.aborted) {
      throw effectiveSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }

    const resolution = await resolveAuthProxy(parsedTarget.href, options);
    if (effectiveSignal?.aborted) {
      throw effectiveSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const cleanInit = buildCleanFetchInit(init, effectiveSignal);

    const dispatch = async (): Promise<Response> => {
      if (resolution.mode === 'system-fetch') {
        if (options.systemFetch) {
          return options.systemFetch(input, cleanInit);
        }
        if (options.baseFetch) {
          if (
            resolution.proxyUrl &&
            (resolution.proxyUrl.startsWith('http://') ||
              resolution.proxyUrl.startsWith('https://'))
          ) {
            const dispatcher = resolveProxyDispatcherForUrl(parsedTarget.href, {
              env: { HTTPS_PROXY: resolution.proxyUrl },
            });
            const proxiedInit: RequestInit = { ...cleanInit };
            if (dispatcher) {
              (proxiedInit as { dispatcher?: unknown }).dispatcher = dispatcher;
            }
            return options.baseFetch(input, proxiedInit);
          }
          return options.baseFetch(input, cleanInit);
        }
        return resolveAuthProxySystemFetch()(input, cleanInit);
      }

      if (resolution.mode === 'proxy') {
        if (
          resolution.proxyUrl.startsWith('http://') ||
          resolution.proxyUrl.startsWith('https://')
        ) {
          let proxyAuthToken: string | undefined;
          if (resolution.source === 'app-custom') {
            const isDefaultVitest = Boolean(process.env.VITEST) && !options.platform;
            const cfg = options.readAppProxyConfig
              ? options.readAppProxyConfig()
              : isDefaultVitest
                ? undefined
                : await defaultReadAppProxyConfig();
            const user = cfg?.proxyUsername?.trim() ?? '';
            const pass = options.readAppProxyPassword
              ? (options.readAppProxyPassword() ?? '')
              : isDefaultVitest
                ? ''
                : ((await defaultReadAppProxyPassword()) ?? '');
            if (user || pass) {
              proxyAuthToken = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
            }
          }
          const dispatcher = resolveProxyDispatcherForUrl(parsedTarget.href, {
            env: { HTTPS_PROXY: resolution.proxyUrl },
            ...(proxyAuthToken ? { token: proxyAuthToken } : {}),
          });
          const proxiedInit: RequestInit = { ...cleanInit };
          if (dispatcher) {
            (proxiedInit as { dispatcher?: unknown }).dispatcher = dispatcher;
          }
          return (options.baseFetch ?? globalThis.fetch)(input, proxiedInit);
        }
        // SOCKS4/4a/5/5h proxy: route through Electron defaultSession (which has appProxyManager
        // configured including local RFC 1929 SOCKS5 auth bridge) when available, else injected baseFetch.
        if (options.systemFetch) {
          return options.systemFetch(input, cleanInit);
        }
        if (options.baseFetch) {
          return options.baseFetch(input, cleanInit);
        }
        return resolveAuthProxySystemFetch()(input, cleanInit);
      }

      // Direct mode: explicit bypasses must not fall back to Chromium's systemFetch
      // (which would still honor OS proxy rules and defeat direct/NO_PROXY/loopback isolation).
      if (
        resolution.source === 'app-off' ||
        resolution.source === 'no-proxy' ||
        resolution.source === 'loopback-bypass'
      ) {
        return (options.baseFetch ?? globalThis.fetch)(
          input,
          options.baseFetch ? cleanInit : withAuthProxyDirectInit(cleanInit),
        );
      }
      if (options.baseFetch) {
        return options.baseFetch(input, cleanInit);
      }
      return (options.systemFetch ?? resolveAuthProxySystemFetch())(input, cleanInit);
    };

    try {
      return await dispatch();
    } catch (error) {
      if (isAbortLikeError(error, effectiveSignal)) {
        if (effectiveSignal?.aborted && effectiveSignal.reason !== undefined) {
          throw effectiveSignal.reason;
        }
        throw error;
      }
      if (error instanceof AuthProxyError) {
        throw error;
      }
      // Never propagate raw upstream errors, headers, bodies, or proxy URLs.
      throw new AuthProxyError('network-failed', 'Authentication network request failed.');
    }
  }) as typeof globalThis.fetch;
}
