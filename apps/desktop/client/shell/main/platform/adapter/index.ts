/**
 * Single-source `HostPlatformAdapter` factory & singleton registry — ZERO Electron imports.
 *
 * Supports Windows (`win32`), macOS (`darwin`), Linux (`linux`), and BS Mode 2 headless
 * server (`hostMode: 'headless-server'`).
 */

import { createDarwinPlatformAdapter, type DarwinPlatformAdapterDeps } from './darwin';
import {
  createHeadlessPlatformAdapter,
  requireDesktopCapability,
  type DesktopCapabilityKey,
  type DesktopCapabilityMap,
  type DesktopCapabilityProbeResult,
  type HeadlessPlatformAdapterOptions,
} from './headless';
import { createLinuxPlatformAdapter, type LinuxPlatformAdapterDeps } from './linux';
import {
  decryptWithSecretStoragePort,
  encryptWithSecretStoragePort,
  evaluateKeyEncryptionDiagnostics,
} from './sharedCredentials';
import {
  buildCliProxyEnvOverlay,
  buildExternalOpenCommandForPlatform,
  buildMergedCliProxyEnv,
  isLoopbackHost,
  isolateTmpDirInEnv,
  matchesNoProxyHost,
  parseElectronResolveProxyResult,
  probeLoopbackTcpPort,
  resolveEnvProxyForUrl,
  sanitizeProxyUrl,
  splitNoProxy,
} from './sharedProxy';
import type { HostExecutionMode, HostPlatformAdapter, SecretStorageBackendPort } from './types';
import { createWin32PlatformAdapter, type Win32PlatformAdapterDeps } from './win32';

export interface CreateHostPlatformAdapterOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly hostMode?: HostExecutionMode;
  readonly env?: NodeJS.ProcessEnv;
  readonly secretStorageBackend?: SecretStorageBackendPort;
  readonly resolveSessionProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly win32Deps?: Win32PlatformAdapterDeps;
  readonly darwinDeps?: DarwinPlatformAdapterDeps;
  readonly linuxDeps?: LinuxPlatformAdapterDeps;
}

const ADAPTER_REGISTRY_SYM = Symbol.for('closure.hostPlatformAdapter');

/**
 * Instantiates a platform adapter for the requested OS & host mode without mutating global state.
 */
export function createHostPlatformAdapter(
  options: CreateHostPlatformAdapterOptions = {},
): HostPlatformAdapter {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;

  if (options.hostMode === 'headless-server') {
    return createHeadlessPlatformAdapter({
      platform,
      arch,
      env,
      secretStorageBackend: options.secretStorageBackend,
      win32Deps: options.win32Deps,
      darwinDeps: options.darwinDeps,
      linuxDeps: options.linuxDeps,
    });
  }

  if (platform === 'win32') {
    return createWin32PlatformAdapter({
      arch,
      env,
      secretStorageBackend: options.secretStorageBackend,
      resolveSessionProxy: options.resolveSessionProxy,
      ...options.win32Deps,
    });
  }

  if (platform === 'darwin') {
    return createDarwinPlatformAdapter({
      arch,
      env,
      secretStorageBackend: options.secretStorageBackend,
      resolveSessionProxy: options.resolveSessionProxy,
      ...options.darwinDeps,
    });
  }

  return createLinuxPlatformAdapter({
    arch,
    env,
    secretStorageBackend: options.secretStorageBackend,
    resolveSessionProxy: options.resolveSessionProxy,
    ...options.linuxDeps,
  });
}

/** Registers the active host platform adapter singleton (e.g. Electron desktop or BS Mode 2 server). */
export function registerHostPlatformAdapter(adapter: HostPlatformAdapter): HostPlatformAdapter {
  (globalThis as Record<symbol, unknown>)[ADAPTER_REGISTRY_SYM] = adapter;
  return adapter;
}

/** Returns the registered `HostPlatformAdapter`, lazily creating a host-OS default when unset. */
export function getHostPlatformAdapter(): HostPlatformAdapter {
  const g = globalThis as Record<symbol, unknown>;
  let current = g[ADAPTER_REGISTRY_SYM] as HostPlatformAdapter | undefined;
  if (!current) {
    current = createHostPlatformAdapter();
    g[ADAPTER_REGISTRY_SYM] = current;
  }
  return current;
}

/** Clears the registered singleton (test isolation only). */
export function resetHostPlatformAdapterForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[ADAPTER_REGISTRY_SYM];
}

export {
  buildCliProxyEnvOverlay,
  buildExternalOpenCommandForPlatform,
  buildMergedCliProxyEnv,
  createDarwinPlatformAdapter,
  createHeadlessPlatformAdapter,
  createLinuxPlatformAdapter,
  createWin32PlatformAdapter,
  decryptWithSecretStoragePort,
  encryptWithSecretStoragePort,
  evaluateKeyEncryptionDiagnostics,
  isLoopbackHost,
  isolateTmpDirInEnv,
  matchesNoProxyHost,
  parseElectronResolveProxyResult,
  probeLoopbackTcpPort,
  requireDesktopCapability,
  resolveEnvProxyForUrl,
  sanitizeProxyUrl,
  splitNoProxy,
};

export type {
  DarwinPlatformAdapterDeps,
  DesktopCapabilityKey,
  DesktopCapabilityMap,
  DesktopCapabilityProbeResult,
  HeadlessPlatformAdapterOptions,
  LinuxPlatformAdapterDeps,
  Win32PlatformAdapterDeps,
};

export type * from './types';
