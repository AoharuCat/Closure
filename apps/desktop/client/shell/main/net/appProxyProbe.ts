import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import {
  DEFAULT_PROXY_TEST_TARGET,
  PROXY_TEST_TARGETS,
  researchProxyTestInputSchema,
  type ProxyTestTarget,
  type ResearchProxyTestInput,
  type ResearchProxyTestResult,
} from '@closure/shared-contracts';
import { resolveDarwinSystemProxy as resolveMacosSystemProxy } from '../platform/adapter/darwin/shellAndProxy';
import { resolveLinuxSystemProxy } from '../platform/adapter/linux/shellAndProxy';
import { assertNoSecretLeakInDto } from '../security/strictSecretVault';
import {
  buildChromiumProxyPlan,
  extractAndSanitizeProxyConfig,
  parseElectronProxyString,
  parseProxyEndpoint,
  type ChromiumProxyConfigLike,
  type HttpProxyAuthTarget,
} from './proxyRules';
import { createSocks5AuthBridge, type Socks5AuthBridgeHandle } from './socks5AuthBridge';

const PROXY_TEST_TIMEOUT_MS = 10_000;
const SYSTEM_PROBE_PARTITION = 'app-proxy-system-probe';
const ALLOWED_TEST_TARGET_SET = new Set<string>(PROXY_TEST_TARGETS);

export interface ElectronSessionProxyLike {
  setProxy(config: ChromiumProxyConfigLike): Promise<void>;
  resolveProxy?(url: string): Promise<string>;
  clearCache?(): Promise<void>;
}

export interface ProxyAuthCredentials {
  readonly username: string;
  readonly password: string;
}

export interface ProxyLoginAuthInfoLike {
  readonly isProxy?: boolean;
  readonly host?: string;
  readonly port?: number;
}

export interface ProxyAuthOverride {
  readonly targets: readonly HttpProxyAuthTarget[];
  readonly credentials: ProxyAuthCredentials;
}

export interface TestProxyConnectionDeps {
  readonly readStoredPassword?: () => string | undefined;
  readonly createSocks5Bridge?: typeof createSocks5AuthBridge;
  readonly createTestSession?: (partition: string) => Promise<ElectronSessionProxyLike | null>;
  readonly performProbeRequest?: (params: {
    readonly targetUrl: ProxyTestTarget;
    readonly testSession: ElectronSessionProxyLike;
    readonly timeoutMs: number;
    readonly authOverride: ProxyAuthOverride | null;
  }) => Promise<{
    readonly statusCode?: number;
    readonly errorCode?: string;
    readonly errorMessage?: string;
  }>;
}

export interface DetectSystemProxyDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly activeModeIsSystem?: boolean;
  readonly resolveElectronSystemProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly resolveMacosProxy?: (targetUrl: string) => Promise<{ readonly url: string } | undefined>;
  readonly resolveLinuxProxy?: () => Promise<string | undefined>;
}

export function scrubProxySecretText(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 2) {
      out = out.split(secret).join('***');
    }
  }
  return out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@\s/]+@/g, '$1***@');
}

export function normalizeProxyAuthHost(host: string | undefined): string {
  return (host ?? '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
}

export function matchesHttpProxyAuthTarget(
  authInfo: ProxyLoginAuthInfoLike | undefined,
  targets: readonly HttpProxyAuthTarget[],
): boolean {
  if (!authInfo || authInfo.isProxy !== true) return false;
  const host = normalizeProxyAuthHost(authInfo.host);
  const port = Number(authInfo.port);
  if (!host || !Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
  return targets.some((t) => t.host === host && t.port === port);
}

export async function loadElectronProxyApis(): Promise<{
  app?: EventEmitter & {
    on?: (...args: unknown[]) => unknown;
    off?: (...args: unknown[]) => unknown;
  };
  session?: {
    defaultSession?: ElectronSessionProxyLike;
    fromPartition?: (partition: string, opts?: { cache?: boolean }) => ElectronSessionProxyLike;
  };
  net?: {
    request?: (options: {
      method?: string;
      url: string;
      session?: unknown;
      redirect?: 'follow' | 'error' | 'manual';
      bypassCustomProtocolHandlers?: boolean;
    }) => EventEmitter & { end(): void; abort(): void };
  };
} | null> {
  try {
    const mod = (await import('electron')) as Record<string, unknown>;
    const root = (mod.default && typeof mod.default === 'object' ? mod.default : mod) as Record<
      string,
      unknown
    >;
    return {
      app: (mod.app ?? root.app) as never,
      session: (mod.session ?? root.session) as never,
      net: (mod.net ?? root.net) as never,
    };
  } catch {
    return null;
  }
}

export function attachBoundedProxyLoginHandler(
  req: EventEmitter,
  resolveCredentials: (authInfo: ProxyLoginAuthInfoLike | undefined) => ProxyAuthCredentials | null,
): void {
  if (!req || typeof req.on !== 'function') return;
  let attempted = false;
  req.on(
    'login',
    (
      authInfo: ProxyLoginAuthInfoLike,
      callback: (username?: string, password?: string) => void,
    ) => {
      if (typeof callback !== 'function') return;
      if (attempted) {
        callback();
        return;
      }
      const creds = resolveCredentials(authInfo);
      if (!creds) {
        callback();
        return;
      }
      attempted = true;
      callback(creds.username, creds.password);
    },
  );
}

async function closeTempBridges(bridges: Map<string, Socks5AuthBridgeHandle>): Promise<void> {
  const handles = [...bridges.values()];
  bridges.clear();
  await Promise.allSettled(handles.map((h) => h.close()));
}

/**
 * Probes the real-time OS/system proxy without disturbing `defaultSession`'s custom/direct override.
 * Always returns a credential-free sanitized proxy URL (e.g. `http://127.0.0.1:7890`) or `null`.
 */
export async function detectSystemProxy(deps: DetectSystemProxyDeps = {}): Promise<string | null> {
  const probeUrl = DEFAULT_PROXY_TEST_TARGET;
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const isDefaultVitest =
    Boolean(process.env.VITEST) && !deps.resolveElectronSystemProxy && !deps.platform;

  try {
    let electronRaw: string | undefined;
    if (deps.resolveElectronSystemProxy) {
      electronRaw = await deps.resolveElectronSystemProxy(probeUrl);
    } else if (!isDefaultVitest) {
      const electron = await loadElectronProxyApis();
      const probeSes =
        electron?.session?.fromPartition?.(SYSTEM_PROBE_PARTITION, { cache: false }) ??
        (deps.activeModeIsSystem ? electron?.session?.defaultSession : undefined);
      if (probeSes && typeof probeSes.resolveProxy === 'function') {
        electronRaw = await probeSes.resolveProxy(probeUrl);
      }
    }
    if (electronRaw !== undefined) {
      const parsed = parseElectronProxyString(electronRaw);
      if (parsed) return parsed.sanitizedUrl;
      if (/^\s*DIRECT\b/i.test(electronRaw)) return null;
    }
  } catch {
    // Fall through to OS-specific / env fallback
  }

  if (deps.resolveMacosProxy || (platform === 'darwin' && !isDefaultVitest)) {
    try {
      const mac = await (
        deps.resolveMacosProxy ??
        ((url: string) =>
          platform === 'darwin'
            ? resolveMacosSystemProxy(url, { skipEnv: true, env })
            : Promise.resolve(undefined))
      )(probeUrl);
      const parsed = parseProxyEndpoint(mac?.url);
      if (parsed) return parsed.sanitizedUrl;
    } catch {
      // Best-effort
    }
  }

  if (deps.resolveLinuxProxy || (platform === 'linux' && !isDefaultVitest)) {
    try {
      const linuxRaw = await (
        deps.resolveLinuxProxy ??
        (async () =>
          (await resolveLinuxSystemProxy('https://api.openai.com', { skipEnv: true, env }))?.url)
      )();
      const parsed = parseProxyEndpoint(linuxRaw);
      if (parsed) return parsed.sanitizedUrl;
    } catch {
      // Best-effort
    }
  }

  if (!isDefaultVitest || deps.env) {
    const candidates = [
      env.HTTPS_PROXY,
      env.https_proxy,
      env.ALL_PROXY,
      env.all_proxy,
      env.HTTP_PROXY,
      env.http_proxy,
    ];
    for (const raw of candidates) {
      const parsed = parseProxyEndpoint(raw);
      if (parsed) return parsed.sanitizedUrl;
    }
  }

  return null;
}

async function defaultPerformProbeRequest(params: {
  readonly targetUrl: ProxyTestTarget;
  readonly testSession: ElectronSessionProxyLike;
  readonly timeoutMs: number;
  readonly authOverride: ProxyAuthOverride | null;
}): Promise<{
  readonly statusCode?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}> {
  const electron = await loadElectronProxyApis();
  if (!electron?.net?.request) {
    return {
      errorCode: 'NET_UNAVAILABLE',
      errorMessage: 'Electron 网络栈当前不可用，无法执行代理连通测试。',
    };
  }
  const createReq = electron.net.request.bind(electron.net);

  return new Promise((resolve) => {
    let settled = false;
    let req: (EventEmitter & { end(): void; abort(): void }) | undefined;
    const finish = (outcome: {
      readonly statusCode?: number;
      readonly errorCode?: string;
      readonly errorMessage?: string;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      try {
        req?.abort();
      } catch {
        /* noop */
      }
      finish({
        errorCode: 'TIMEOUT',
        errorMessage: `代理连通测试超时（>${Math.round(params.timeoutMs / 1000)}s）`,
      });
    }, params.timeoutMs);

    try {
      req = createReq({
        method: 'GET',
        url: params.targetUrl,
        session: params.testSession,
        redirect: 'manual',
        bypassCustomProtocolHandlers: true,
      });
    } catch (err) {
      finish({
        errorCode: 'REQUEST_INIT_FAILED',
        errorMessage: err instanceof Error ? err.message : '无法初始化测试请求',
      });
      return;
    }

    attachBoundedProxyLoginHandler(req, (authInfo) => {
      if (!params.authOverride) return null;
      if (!matchesHttpProxyAuthTarget(authInfo, params.authOverride.targets)) return null;
      const { username, password } = params.authOverride.credentials;
      return username || password ? { username, password } : null;
    });

    req.on('redirect', (statusCode: number) => {
      try {
        req?.abort();
      } catch {
        /* noop */
      }
      finish({ statusCode });
    });

    req.on('response', (res: EventEmitter & { statusCode: number }) => {
      const code = res.statusCode;
      res.on('error', () => {});
      try {
        req?.abort();
      } catch {
        /* noop */
      }
      finish({ statusCode: code });
    });

    req.on('error', (err: Error) => {
      finish({
        errorCode: 'NETWORK_ERROR',
        errorMessage: err?.message || '网络连接失败',
      });
    });

    try {
      req.end();
    } catch (err) {
      finish({
        errorCode: 'REQUEST_SEND_FAILED',
        errorMessage: err instanceof Error ? err.message : '发送测试请求失败',
      });
    }
  });
}

/**
 * Tests a draft proxy configuration in complete isolation using a disposable
 * ephemeral Electron partition and temporary SOCKS5 auth bridge (if required).
 *
 * - Strictly validates input via `researchProxyTestInputSchema` (whitelisted public targets only; zero SSRF).
 * - Never mutates `defaultSession`, `researchSession`, or persisted config.
 * - Never returns or logs plaintext passwords (enforced by `assertNoSecretLeakInDto`).
 */
export async function testProxyConnection(
  rawInput: ResearchProxyTestInput,
  deps: TestProxyConnectionDeps = {},
): Promise<ResearchProxyTestResult> {
  const parsed = researchProxyTestInputSchema.parse(rawInput);
  const targetUrl: ProxyTestTarget = parsed.targetUrl ?? DEFAULT_PROXY_TEST_TARGET;
  if (!ALLOWED_TEST_TARGET_SET.has(targetUrl)) {
    throw new Error('Unsupported proxy test target');
  }

  const { sanitizedConfig, extractedUsername, extractedPassword } = extractAndSanitizeProxyConfig(
    parsed.net,
  );
  const effectiveUsername = sanitizedConfig.proxyUsername ?? extractedUsername;
  const effectivePassword =
    parsed.net.clearProxyPassword === true
      ? undefined
      : parsed.net.proxyPassword && parsed.net.proxyPassword.length > 0
        ? parsed.net.proxyPassword
        : (extractedPassword ?? (deps.readStoredPassword ? deps.readStoredPassword() : undefined));

  const knownSecrets = [parsed.net.proxyPassword, extractedPassword, effectivePassword].filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  );
  const hasCredentials = Boolean(effectiveUsername || effectivePassword);

  const initialPlan = buildChromiumProxyPlan(sanitizedConfig, { hasCredentials });
  const tempBridges = new Map<string, Socks5AuthBridgeHandle>();
  const bridgeUrlMap = new Map<string, string>();
  const reverseBridgeMap = new Map<string, string>();
  const startedAt = Date.now();
  let testSession: ElectronSessionProxyLike | null = null;

  try {
    if (initialPlan.socks5AuthUpstreams.length > 0 && hasCredentials) {
      const startBridge = deps.createSocks5Bridge ?? createSocks5AuthBridge;
      for (const ep of initialPlan.socks5AuthUpstreams) {
        const handle = await startBridge({
          upstreamHost: ep.host,
          upstreamPort: ep.port,
          username: effectiveUsername ?? '',
          password: effectivePassword ?? '',
        });
        tempBridges.set(ep.sanitizedUrl, handle);
        bridgeUrlMap.set(ep.sanitizedUrl, handle.localProxyUrl);
        reverseBridgeMap.set(handle.localProxyUrl, ep.sanitizedUrl);
      }
    }

    const finalPlan = buildChromiumProxyPlan(sanitizedConfig, {
      hasCredentials,
      socks5BridgeMap: bridgeUrlMap,
    });

    const partition = `proxy-test-${randomUUID()}`;
    if (deps.createTestSession) {
      testSession = await deps.createTestSession(partition);
    } else {
      const electron = await loadElectronProxyApis();
      testSession = electron?.session?.fromPartition?.(partition, { cache: false }) ?? null;
    }

    if (!testSession || typeof testSession.setProxy !== 'function') {
      const unavailable: ResearchProxyTestResult = {
        ok: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        resolvedProxy: finalPlan.displaySummary,
        errorCode: 'SESSION_UNAVAILABLE',
        errorMessage: '当前运行环境不支持隔离代理会话测试。',
      };
      assertNoSecretLeakInDto(unavailable, { knownSecrets });
      return unavailable;
    }

    await testSession.setProxy(finalPlan.electronProxyConfig);

    let resolvedProxy: string | null = finalPlan.displaySummary;
    if (typeof testSession.resolveProxy === 'function') {
      try {
        const rawResolved = await testSession.resolveProxy(targetUrl);
        const parsedResolved = parseElectronProxyString(rawResolved);
        if (parsedResolved) {
          resolvedProxy =
            reverseBridgeMap.get(parsedResolved.sanitizedUrl) ?? parsedResolved.sanitizedUrl;
        } else if (/^\s*DIRECT\b/i.test(rawResolved)) {
          resolvedProxy = 'DIRECT';
        }
      } catch {
        // Keep plan display summary
      }
    }

    const authOverride: ProxyAuthOverride | null =
      finalPlan.httpAuthTargets.length > 0 && hasCredentials
        ? {
            targets: finalPlan.httpAuthTargets,
            credentials: { username: effectiveUsername ?? '', password: effectivePassword ?? '' },
          }
        : null;

    const probeStart = Date.now();
    const outcome = await (deps.performProbeRequest ?? defaultPerformProbeRequest)({
      targetUrl,
      testSession,
      timeoutMs: PROXY_TEST_TIMEOUT_MS,
      authOverride,
    });
    const latencyMs = Math.max(0, Date.now() - probeStart);

    let result: ResearchProxyTestResult;
    if (typeof outcome.statusCode === 'number') {
      if (outcome.statusCode === 407) {
        result = {
          ok: false,
          latencyMs,
          resolvedProxy,
          statusCode: 407,
          errorCode: 'PROXY_AUTH_REQUIRED',
          errorMessage: '代理服务器要求身份验证或用户名/密码错误（HTTP 407）。',
        };
      } else if (outcome.statusCode >= 200 && outcome.statusCode < 400) {
        result = { ok: true, latencyMs, resolvedProxy, statusCode: outcome.statusCode };
      } else {
        result = {
          ok: false,
          latencyMs,
          resolvedProxy,
          statusCode: outcome.statusCode,
          errorCode: 'HTTP_ERROR',
          errorMessage: `测试目标返回 HTTP ${outcome.statusCode}`,
        };
      }
    } else {
      result = {
        ok: false,
        latencyMs,
        resolvedProxy,
        errorCode: outcome.errorCode ?? 'NETWORK_ERROR',
        errorMessage: scrubProxySecretText(
          outcome.errorMessage ?? '代理连接测试失败',
          knownSecrets,
        ),
      };
    }

    assertNoSecretLeakInDto(result, { knownSecrets });
    return result;
  } catch (err) {
    const failed: ResearchProxyTestResult = {
      ok: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      resolvedProxy: initialPlan.displaySummary,
      errorCode: 'TEST_FAILED',
      errorMessage: scrubProxySecretText(
        err instanceof Error ? err.message : String(err),
        knownSecrets,
      ),
    };
    assertNoSecretLeakInDto(failed, { knownSecrets });
    return failed;
  } finally {
    await closeTempBridges(tempBridges);
    if (testSession?.clearCache) {
      await testSession.clearCache().catch(() => {});
    }
  }
}
