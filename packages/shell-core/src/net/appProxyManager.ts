import type { EventEmitter } from 'node:events';
import { setProtocolHttpProxyResolver } from '@closure/model-protocols';
import type { ResearchNetConfig } from '@closure/shared-contracts';
import { getLogger } from '../logger';
import { getProxyConfigLoader, getResearchSessionViaPort } from '../core/hostNetPort';
import {
  decryptSecret,
  encryptSecret,
  isStrongOsEncryptionAvailable,
  sessionEphemeralSecrets,
} from '../security/strictSecretVault';
import {
  buildChromiumProxyPlan,
  extractAndSanitizeProxyConfig,
  resolveProxyEndpointForTarget,
  type HttpProxyAuthTarget,
} from './proxyRules';
import { createSocks5AuthBridge, type Socks5AuthBridgeHandle } from './socks5AuthBridge';
import {
  attachBoundedProxyLoginHandler,
  detectSystemProxy,
  loadElectronProxyApis,
  matchesHttpProxyAuthTarget,
  normalizeProxyAuthHost,
  scrubProxySecretText,
  testProxyConnection,
  type DetectSystemProxyDeps,
  type ElectronSessionProxyLike,
  type ProxyAuthCredentials,
  type ProxyAuthOverride,
  type ProxyLoginAuthInfoLike,
  type TestProxyConnectionDeps,
} from './appProxyProbe';

export {
  detectSystemProxy,
  testProxyConnection,
  isStrongOsEncryptionAvailable,
  type DetectSystemProxyDeps,
  type ElectronSessionProxyLike,
  type ProxyAuthCredentials,
  type ProxyAuthOverride,
  type ProxyLoginAuthInfoLike,
  type TestProxyConnectionDeps,
};

export const APP_PROXY_EPHEMERAL_NAMESPACE = 'app-proxy';
export const APP_PROXY_PASSWORD_EPHEMERAL_KEY = 'password';

const LOGIN_LOOP_WINDOW_MS = 3_000;

export interface ApplyAppProxyOptions {
  readonly password?: string;
  readonly defaultSession?: ElectronSessionProxyLike | null;
  readonly researchSession?: ElectronSessionProxyLike | null;
  readonly createSocks5Bridge?: typeof createSocks5AuthBridge;
}

let activeConfig: ResearchNetConfig = { proxyMode: 'system' };
let activeCredentials: { username?: string; password?: string } = {};
let activeHttpAuthTargets: readonly HttpProxyAuthTarget[] = [];
let activeSocks5Bridges = new Map<string, Socks5AuthBridgeHandle>();
let applyEpoch = 0;
let appLoginListenerInstalled = false;
let appLoginListenerRef: ((...args: unknown[]) => void) | null = null;
let lastDetectedSystemProxy: string | null = null;
const recentAppLoginAttempts = new Map<string, { count: number; ts: number }>();

/** Returns the most recently probed OS/system proxy (credential-free) or `null`. */
export function getLastDetectedSystemProxy(): string | null {
  return lastDetectedSystemProxy;
}

/** Refreshes the cached OS/system proxy summary asynchronously and returns it. */
export async function refreshDetectedSystemProxy(
  deps: DetectSystemProxyDeps = {},
): Promise<string | null> {
  const detected = await detectSystemProxy({
    ...deps,
    activeModeIsSystem: activeConfig.proxyMode === 'system',
  });
  lastDetectedSystemProxy = detected;
  return detected;
}

/**
 * Resolves HTTP/HTTPS 407 proxy credentials ONLY when `authInfo.isProxy === true`
 * AND `host:port` matches an actively configured HTTP/HTTPS proxy server.
 */
export function resolveHttpProxyAuthForChallenge(
  authInfo: ProxyLoginAuthInfoLike | undefined,
  override?: ProxyAuthOverride | null,
): ProxyAuthCredentials | null {
  if (override) {
    if (!matchesHttpProxyAuthTarget(authInfo, override.targets)) return null;
    if (!override.credentials.username && !override.credentials.password) return null;
    return override.credentials;
  }
  if (!matchesHttpProxyAuthTarget(authInfo, activeHttpAuthTargets)) return null;
  const username = activeCredentials.username ?? '';
  const password = activeCredentials.password ?? '';
  if (!username && !password) return null;
  return { username, password };
}

/**
 * Attaches a bounded (max 1 attempt) `'login'` listener on an Electron `net.request`
 * `ClientRequest` so HTTP/HTTPS 407 proxy auth works seamlessly on `systemFetch` and probes.
 */
export function attachAppProxyLoginHandler(
  req: EventEmitter,
  override?: ProxyAuthOverride | null,
): void {
  attachBoundedProxyLoginHandler(req, (authInfo) =>
    resolveHttpProxyAuthForChallenge(authInfo, override),
  );
}

/** Installs the global Electron `app.on('login')` 407 proxy auth listener (idempotent). */
export async function installAppProxyLoginListener(): Promise<void> {
  if (appLoginListenerInstalled) return;
  const electron = await loadElectronProxyApis();
  if (!electron?.app || typeof electron.app.on !== 'function') return;
  if (appLoginListenerInstalled) return;

  const listener = (
    event: { preventDefault?: () => void },
    _webContents: unknown,
    details: { url?: string } | undefined,
    authInfo: ProxyLoginAuthInfoLike,
    callback: (username?: string, password?: string) => void,
  ) => {
    const creds = resolveHttpProxyAuthForChallenge(authInfo);
    if (!creds) return;
    event?.preventDefault?.();

    const now = Date.now();
    const attemptKey = `${normalizeProxyAuthHost(authInfo.host)}:${authInfo.port ?? 0}|${details?.url ?? ''}`;
    const prev = recentAppLoginAttempts.get(attemptKey);
    if (prev && now - prev.ts < LOGIN_LOOP_WINDOW_MS && prev.count >= 1) {
      recentAppLoginAttempts.delete(attemptKey);
      callback();
      return;
    }
    if (recentAppLoginAttempts.size > 64) {
      recentAppLoginAttempts.clear();
    }
    recentAppLoginAttempts.set(attemptKey, {
      count: prev && now - prev.ts < LOGIN_LOOP_WINDOW_MS ? prev.count + 1 : 1,
      ts: now,
    });
    callback(creds.username, creds.password);
  };

  appLoginListenerInstalled = true;
  appLoginListenerRef = listener as (...args: unknown[]) => void;
  electron.app.on('login', listener);
}

function syncProtocolHttpProxyResolver(): void {
  setProtocolHttpProxyResolver((targetUrl: string) => {
    if (activeConfig.proxyMode === 'off') {
      return { mode: 'direct' };
    }
    if (activeConfig.proxyMode === 'custom') {
      const resolved = resolveProxyEndpointForTarget(activeConfig, targetUrl);
      if (resolved.mode === 'direct') {
        return { mode: 'direct' };
      }
      if (resolved.mode === 'proxy' && resolved.endpoint?.isHttpLike) {
        const user = activeCredentials.username ?? '';
        const pass = activeCredentials.password ?? '';
        const token =
          user || pass
            ? `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`
            : undefined;
        return {
          mode: 'proxy',
          proxyUrl: resolved.endpoint.sanitizedUrl,
          ...(token ? { token } : {}),
        };
      }
    }
    return undefined;
  });
}

async function closeBridges(bridges: Map<string, Socks5AuthBridgeHandle>): Promise<void> {
  const handles = [...bridges.values()];
  bridges.clear();
  await Promise.allSettled(handles.map((h) => h.close()));
}

/** Encrypts a proxy password with StrictSecretVault (Fail-Closed, never plaintext). */
export function encryptProxyPasswordForVault(password: string): string {
  return encryptSecret(password);
}

/** Decrypts a stored proxy password from StrictSecretVault (`csv1:` / legacy `v10`/`v11`) or RAM ephemeral store. */
export function decryptStoredProxyPassword(encrypted?: string): string | undefined {
  if (encrypted?.trim()) {
    return decryptSecret(encrypted.trim());
  }
  return sessionEphemeralSecrets.get(
    APP_PROXY_EPHEMERAL_NAMESPACE,
    APP_PROXY_PASSWORD_EPHEMERAL_KEY,
  );
}

/** Fast non-decrypting presence check for View DTOs (`hasProxyPassword`). */
export function hasStoredProxyPassword(encrypted?: string): boolean {
  return Boolean(
    encrypted?.trim() ||
      sessionEphemeralSecrets.has(APP_PROXY_EPHEMERAL_NAMESPACE, APP_PROXY_PASSWORD_EPHEMERAL_KEY),
  );
}

/** Returns the active local `127.0.0.1:<port>` SOCKS5 bridge URL for an upstream if running. */
export function getActiveSocks5BridgeUrl(sanitizedUpstreamUrl: string): string | undefined {
  return activeSocks5Bridges.get(sanitizedUpstreamUrl)?.localProxyUrl;
}

/** Returns a read-only snapshot of active proxy state (for diagnostics/tests; zero plaintext password). */
export function getActiveAppProxyState(): {
  readonly config: ResearchNetConfig;
  readonly httpAuthTargets: readonly HttpProxyAuthTarget[];
  readonly activeBridgeCount: number;
  readonly hasActivePassword: boolean;
} {
  return {
    config: activeConfig,
    httpAuthTargets: activeHttpAuthTargets,
    activeBridgeCount: activeSocks5Bridges.size,
    hasActivePassword: Boolean(activeCredentials.password),
  };
}

/**
 * Applies the app-wide proxy configuration simultaneously to `session.defaultSession`
 * AND `getResearchSession()` (keeping both session partitions fully isolated),
 * manages the RFC 1929 SOCKS5 local auth bridge lifecycle, and updates HTTP 407 auth
 * targets and `@closure/model-protocols` `verifySsl` HTTP proxy resolution.
 */
export async function applyAppProxy(
  config: ResearchNetConfig,
  options: ApplyAppProxyOptions = {},
): Promise<void> {
  const myEpoch = ++applyEpoch;
  const { sanitizedConfig, extractedUsername, extractedPassword } =
    extractAndSanitizeProxyConfig(config);
  const effectiveUsername = sanitizedConfig.proxyUsername ?? extractedUsername;
  const effectivePassword = options.password ?? extractedPassword;
  const hasCredentials = Boolean(effectiveUsername || effectivePassword);

  const initialPlan = buildChromiumProxyPlan(sanitizedConfig, { hasCredentials });
  const nextBridges = new Map<string, Socks5AuthBridgeHandle>();
  const bridgeUrlMap = new Map<string, string>();

  if (initialPlan.socks5AuthUpstreams.length > 0 && hasCredentials) {
    const startBridge = options.createSocks5Bridge ?? createSocks5AuthBridge;
    try {
      for (const ep of initialPlan.socks5AuthUpstreams) {
        const handle = await startBridge({
          upstreamHost: ep.host,
          upstreamPort: ep.port,
          username: effectiveUsername ?? '',
          password: effectivePassword ?? '',
        });
        nextBridges.set(ep.sanitizedUrl, handle);
        bridgeUrlMap.set(ep.sanitizedUrl, handle.localProxyUrl);
      }
    } catch (err) {
      await closeBridges(nextBridges);
      getLogger().warn(
        {
          err: scrubProxySecretText(err instanceof Error ? err.message : String(err), [
            effectivePassword,
          ]),
        },
        'applyAppProxy: failed to start local SOCKS5 auth bridge',
      );
      return;
    }
  }

  if (myEpoch !== applyEpoch) {
    await closeBridges(nextBridges);
    return;
  }

  const finalPlan = buildChromiumProxyPlan(sanitizedConfig, {
    hasCredentials,
    socks5BridgeMap: bridgeUrlMap,
  });

  const previousBridges = activeSocks5Bridges;
  activeSocks5Bridges = nextBridges;
  activeConfig = sanitizedConfig;
  activeCredentials = {
    ...(effectiveUsername ? { username: effectiveUsername } : {}),
    ...(effectivePassword ? { password: effectivePassword } : {}),
  };
  activeHttpAuthTargets = finalPlan.httpAuthTargets;
  recentAppLoginAttempts.clear();

  syncProtocolHttpProxyResolver();
  void installAppProxyLoginListener();

  const electron = await loadElectronProxyApis();
  const defaultSes =
    options.defaultSession !== undefined
      ? options.defaultSession
      : (electron?.session?.defaultSession ?? null);

  let researchSes: ElectronSessionProxyLike | null = null;
  if (options.researchSession !== undefined) {
    researchSes = options.researchSession;
  } else {
    try {
      researchSes = getResearchSessionViaPort() as unknown as ElectronSessionProxyLike;
    } catch {
      researchSes = null;
    }
  }

  const targets: Array<{ name: string; ses: ElectronSessionProxyLike }> = [];
  if (defaultSes && typeof defaultSes.setProxy === 'function') {
    targets.push({ name: 'defaultSession', ses: defaultSes });
  }
  if (researchSes && typeof researchSes.setProxy === 'function' && researchSes !== defaultSes) {
    targets.push({ name: 'researchSession', ses: researchSes });
  }

  await Promise.allSettled(
    targets.map(async ({ name, ses }) => {
      try {
        await ses.setProxy(finalPlan.electronProxyConfig);
      } catch (err) {
        getLogger().warn(
          {
            session: name,
            mode: finalPlan.mode,
            err: scrubProxySecretText(err instanceof Error ? err.message : String(err), [
              effectivePassword,
            ]),
          },
          'applyAppProxy: setProxy failed',
        );
      }
    }),
  );

  await closeBridges(previousBridges);
}

/**
 * Startup entrypoint for `main/index.ts`:
 * installs HTTP 407 proxy auth listener, applies persisted proxy config, and probes OS system proxy.
 */
export async function initAppProxyManager(
  loadInitial?: () => { readonly config: ResearchNetConfig; readonly password?: string },
): Promise<void> {
  await installAppProxyLoginListener();
  let config: ResearchNetConfig = { proxyMode: 'system' };
  let password: string | undefined;
  try {
    if (loadInitial) {
      const loaded = loadInitial();
      config = loaded.config;
      password = loaded.password;
    } else {
      const registeredLoader = getProxyConfigLoader();
      if (registeredLoader) {
        const loaded = registeredLoader();
        config = loaded.config;
        password = loaded.password;
      }
    }
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'initAppProxyManager: failed to read stored proxy config, falling back to system mode',
    );
  }
  await applyAppProxy(config, { password });
  await refreshDetectedSystemProxy().catch(() => null);
}

/**
 * Shutdown entrypoint for `main/index.ts` quit drain:
 * stops all local SOCKS5 auth bridges, removes `app.on('login')`, and clears in-memory secrets.
 */
export async function disposeAppProxyManager(): Promise<void> {
  applyEpoch += 1;
  await closeBridges(activeSocks5Bridges);
  activeCredentials = {};
  activeHttpAuthTargets = [];
  activeConfig = { proxyMode: 'system' };
  lastDetectedSystemProxy = null;
  recentAppLoginAttempts.clear();
  setProtocolHttpProxyResolver(undefined);

  if (appLoginListenerInstalled && appLoginListenerRef) {
    const electron = await loadElectronProxyApis();
    try {
      electron?.app?.off?.('login', appLoginListenerRef);
    } catch {
      // Ignore teardown errors during shutdown
    }
    appLoginListenerInstalled = false;
    appLoginListenerRef = null;
  }
}

/** Alias for `disposeAppProxyManager` used by `main/index.ts` quit drain. */
export const shutdownAppProxy = disposeAppProxyManager;
