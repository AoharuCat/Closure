/**
 * BS Mode 2 Headless / Remote Server `HostPlatformAdapter` — ZERO Electron imports.
 *
 * - `hostMode: 'headless-server'`
 * - Delegates `process`, `shellEnv`, `filesystem`, and `computeBackend` to the underlying
 *   host OS adapter (`linux` / `darwin` / `win32`) so headless servers retain full local
 *   model routing (Metal/CUDA/ROCm/Vulkan/CPU), PGID cleanup, UDS/APFS path safety, OCR,
 *   and system proxy resolution.
 * - `credentials`: strictly Fail-Closed when no external `SecretStorageBackendPort`
 *   (KMS / HashiCorp Vault / systemd credentials) is injected — always returns
 *   `remediationCode: 'linux-headless-session-only'` and NEVER degrades to plaintext.
 * - `desktopOpen` / `appIntegration` / `windowChrome`: explicitly `undefined` so business
 *   domains probe capability cleanly with zero crashes in headless environments.
 */

import { createDarwinPlatformAdapter, type DarwinPlatformAdapterDeps } from './darwin';
import { createLinuxPlatformAdapter, type LinuxPlatformAdapterDeps } from './linux';
import { evaluateKeyEncryptionDiagnostics } from './sharedCredentials';
import type {
  EncryptionProbeOptions,
  HostAppIntegrationPort,
  HostDesktopOpenPort,
  HostPlatformAdapter,
  HostWindowChromePort,
  OsEncryptionDiagnostics,
  SecretStorageBackendPort,
} from './types';
import { createWin32PlatformAdapter, type Win32PlatformAdapterDeps } from './win32';

export interface HeadlessPlatformAdapterOptions {
  /** Underlying host OS platform (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Underlying host CPU architecture (defaults to `process.arch`). */
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Optional external KMS / Vault / systemd-creds backend (sync or async). */
  readonly secretStorageBackend?: SecretStorageBackendPort;
  /** Optional pre-constructed OS delegate (useful for unit testing or custom server hosts). */
  readonly osDelegate?: HostPlatformAdapter;
  readonly win32Deps?: Win32PlatformAdapterDeps;
  readonly darwinDeps?: DarwinPlatformAdapterDeps;
  readonly linuxDeps?: LinuxPlatformAdapterDeps;
}

export type DesktopCapabilityKey = 'desktopOpen' | 'appIntegration' | 'windowChrome';

export type DesktopCapabilityMap = {
  readonly desktopOpen: HostDesktopOpenPort;
  readonly appIntegration: HostAppIntegrationPort;
  readonly windowChrome: HostWindowChromePort;
};

export type DesktopCapabilityProbeResult<K extends DesktopCapabilityKey> =
  | { readonly supported: true; readonly capability: DesktopCapabilityMap[K] }
  | { readonly supported: false; readonly reason: 'headless-host' | 'capability-unavailable' };

/**
 * Safe typed capability probe for optional desktop ports (`desktopOpen`, `appIntegration`,
 * `windowChrome`). Never throws in headless BS Mode 2 environments.
 */
export function requireDesktopCapability<K extends DesktopCapabilityKey>(
  adapter: HostPlatformAdapter,
  key: K,
): DesktopCapabilityProbeResult<K> {
  const port = adapter[key];
  if (port !== undefined) {
    return { supported: true, capability: port as DesktopCapabilityMap[K] };
  }
  return {
    supported: false,
    reason: adapter.hostMode === 'headless-server' ? 'headless-host' : 'capability-unavailable',
  };
}

function createHostOsDelegate(options: HeadlessPlatformAdapterOptions): HostPlatformAdapter {
  if (options.osDelegate) return options.osDelegate;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;

  if (platform === 'win32') {
    return createWin32PlatformAdapter({ arch, env, ...options.win32Deps });
  }
  if (platform === 'darwin') {
    return createDarwinPlatformAdapter({ arch, env, ...options.darwinDeps });
  }
  return createLinuxPlatformAdapter({ arch, env, ...options.linuxDeps });
}

/**
 * Creates a BS Mode 2 headless server `HostPlatformAdapter`.
 */
export function createHeadlessPlatformAdapter(
  options: HeadlessPlatformAdapterOptions = {},
): HostPlatformAdapter {
  const osDelegate = createHostOsDelegate(options);
  const platform = options.platform ?? osDelegate.platform;
  const arch = options.arch ?? osDelegate.arch;
  const env = options.env ?? process.env;
  const externalBackend = options.secretStorageBackend;

  return {
    platform,
    arch,
    hostMode: 'headless-server',
    process: osDelegate.process,
    shellEnv: osDelegate.shellEnv,
    filesystem: osDelegate.filesystem,
    computeBackend: osDelegate.computeBackend,

    credentials: {
      probeKeyEncryptionDiagnostics: (opts?: EncryptionProbeOptions): OsEncryptionDiagnostics =>
        evaluateKeyEncryptionDiagnostics({
          platform,
          defaultBackend: externalBackend,
          options: { env, ...opts },
          headlessMode: true,
        }),
      probeExternalCliCredentials: async () => null,
      getSecretStorageBackend: () => externalBackend,
    },

    desktopOpen: undefined,
    appIntegration: undefined,
    windowChrome: undefined,
  };
}
