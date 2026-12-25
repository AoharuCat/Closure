/**
 * Tier-0 Cross-Host Network & Proxy Integration Port (`HostNetPort`) — ZERO Electron imports.
 *
 * Allows `@closure/shell-core`'s `net/*` and `tools/verifiedArtifactDownloader.ts` to use
 * host-provided Chromium `net` / `session` / `app` proxy hooks when running inside Electron,
 * and gracefully fall back to Node `globalThis.fetch` / env proxy settings in BS Mode 2
 * headless servers and pure-Node tests.
 */

import type { EventEmitter } from 'node:events';
import type { ResearchNetConfig } from '@closure/shared-contracts';

export interface HostElectronNetClientRequestLike extends EventEmitter {
  setHeader(name: string, value: string): void;
  write(chunk: Uint8Array | Buffer): void;
  end(): void;
  abort(): void;
}

export interface HostElectronNetLike {
  fetch?: (
    input: string,
    init?: RequestInit & { bypassCustomProtocolHandlers?: boolean },
  ) => Promise<Response>;
  request?: (options: {
    method?: string;
    url: string;
    session?: unknown;
    redirect?: 'follow' | 'error' | 'manual';
    bypassCustomProtocolHandlers?: boolean;
  }) => HostElectronNetClientRequestLike;
}

export interface HostElectronSessionProxyLike {
  setProxy(config: {
    mode?: string;
    proxyRules?: string;
    proxyBypassRules?: string;
  }): Promise<void>;
  closeAllConnections?(): Promise<void>;
  resolveProxy?(url: string): Promise<string>;
}

export interface HostElectronNetApis {
  readonly app?: {
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
    off?: (event: string, listener: (...args: unknown[]) => void) => void;
  };
  readonly session?: {
    defaultSession?: HostElectronSessionProxyLike;
  };
  readonly net?: HostElectronNetLike;
}

export type HostProxyConfigLoader = () => {
  readonly config: ResearchNetConfig;
  readonly password?: string;
};

interface HostNetPortStore {
  apis?: HostElectronNetApis;
  apisLoader?: () => HostElectronNetApis | null;
  researchSessionProvider?: () => HostElectronSessionProxyLike | null;
  proxyConfigLoader?: HostProxyConfigLoader;
}

const SYM = Symbol.for('closure.hostNetPort');

function getStore(): HostNetPortStore {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as HostNetPortStore | undefined;
  if (!store) {
    store = {};
    g[SYM] = store;
  }
  return store;
}

/** Registers Electron `app`/`session`/`net` bindings (or a lazy loader) from Layer 6. */
export function registerHostElectronNetApis(
  apis: HostElectronNetApis | (() => HostElectronNetApis | null) | null,
): void {
  const store = getStore();
  if (apis === null) {
    delete store.apis;
    delete store.apisLoader;
  } else if (typeof apis === 'function') {
    delete store.apis;
    store.apisLoader = apis;
  } else {
    store.apis = apis;
    delete store.apisLoader;
  }
}

export function getHostElectronNetApis(): HostElectronNetApis | null {
  const store = getStore();
  if (store.apis) return store.apis;
  if (store.apisLoader) {
    try {
      return store.apisLoader();
    } catch {
      return null;
    }
  }
  return null;
}

/** Registers the research Chromium session provider without importing `research/researchSession.ts`. */
export function registerResearchSessionProvider(
  provider: (() => HostElectronSessionProxyLike | null) | null,
): void {
  const store = getStore();
  if (provider === null) delete store.researchSessionProvider;
  else store.researchSessionProvider = provider;
}

export function getResearchSessionViaPort(): HostElectronSessionProxyLike | null {
  const provider = getStore().researchSessionProvider;
  if (typeof provider !== 'function') return null;
  try {
    return provider() ?? null;
  } catch {
    return null;
  }
}

/** Registers the initial proxy config loader without importing `config/userPreferencesStore.ts`. */
export function registerProxyConfigLoader(loader: HostProxyConfigLoader | null): void {
  const store = getStore();
  if (loader === null) delete store.proxyConfigLoader;
  else store.proxyConfigLoader = loader;
}

export function getProxyConfigLoader(): HostProxyConfigLoader | undefined {
  return getStore().proxyConfigLoader;
}

export function resetHostNetPortForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
