/**
 * Fail-Closed OS & Headless credential encryption diagnostics — ZERO Electron imports.
 *
 * Accepts an injected `SecretStorageBackendPort` (bridged from Electron `safeStorage` in
 * `electronUiBindings.ts` or from an external KMS / HashiCorp Vault / systemd-creds backend
 * in BS Mode 2). Never degrades to plaintext persistence.
 */

import type {
  EncryptionProbeOptions,
  OsEncryptionDiagnostics,
  SecretStorageBackendPort,
} from './types';

export const WEAK_LINUX_STORAGE_BACKENDS: ReadonlySet<string> = new Set([
  '',
  'basic_text',
  'unknown',
]);

export const KNOWN_STRONG_LINUX_STORAGE_BACKENDS: ReadonlySet<string> = new Set([
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
]);

export function isLinuxHeadlessSessionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
}

export function buildLinuxEncryptionFailureRemediation(env: NodeJS.ProcessEnv = process.env): {
  readonly remediationCode: 'linux-headless-session-only' | 'linux-keyring-unlock-required';
  readonly guidance: string;
} {
  if (isLinuxHeadlessSessionEnv(env)) {
    return {
      remediationCode: 'linux-headless-session-only',
      guidance:
        'Linux headless session detected (no DISPLAY or WAYLAND_DISPLAY) and no protected OS keyring is active. Start a desktop D-Bus session with GNOME Keyring (libsecret) or KWallet unlocked, or use session-only RAM credentials; Closure refuses plaintext credential persistence.',
    };
  }
  return {
    remediationCode: 'linux-keyring-unlock-required',
    guidance:
      'Linux OS keyring is unavailable or using an unprotected backend (basic_text/unknown). Install and unlock GNOME Keyring (libsecret) or KWallet in your desktop session, then retry; Closure refuses plaintext credential persistence.',
  };
}

export function buildHeadlessUnconfiguredDiagnostics(
  platform: NodeJS.Platform,
): OsEncryptionDiagnostics {
  return {
    available: false,
    platform,
    backend: null,
    reason: 'safe-storage-unavailable',
    remediationCode: 'linux-headless-session-only',
    guidance:
      'Headless BS Mode 2 server has no external SecretStorageBackendPort (KMS/Vault) injected. Refusing plaintext credential persistence; inject a strong backend or use RAM-only session credentials.',
  };
}

export interface EvaluateEncryptionDiagnosticsParams {
  readonly platform: NodeJS.Platform;
  readonly defaultBackend?: SecretStorageBackendPort;
  readonly options?: EncryptionProbeOptions;
  /** When true, missing backend ALWAYS fails closed with `linux-headless-session-only`. */
  readonly headlessMode?: boolean;
}

/**
 * Evaluates strong encryption availability without throwing and without importing Electron.
 */
export function evaluateKeyEncryptionDiagnostics(
  params: EvaluateEncryptionDiagnosticsParams,
): OsEncryptionDiagnostics {
  const { platform, defaultBackend, options, headlessMode = false } = params;
  const env = options?.env ?? process.env;
  const strictAllowlist = options?.strictLinuxBackendAllowlist ?? true;
  const backend = options?.storage ?? defaultBackend;

  try {
    if (!backend || typeof backend.isEncryptionAvailable !== 'function') {
      if (headlessMode) {
        return buildHeadlessUnconfiguredDiagnostics(platform);
      }
      if (platform === 'linux') {
        return {
          available: false,
          platform,
          backend: null,
          reason: 'safe-storage-unavailable',
          ...buildLinuxEncryptionFailureRemediation(env),
        };
      }
      return {
        available: false,
        platform,
        backend: null,
        reason: 'safe-storage-unavailable',
        remediationCode: 'os-encryption-unavailable',
        guidance:
          'OS credential encryption (safeStorage) is unavailable; refusing plaintext credential persistence.',
      };
    }

    if (!backend.isEncryptionAvailable()) {
      if (headlessMode) {
        return buildHeadlessUnconfiguredDiagnostics(platform);
      }
      if (platform === 'linux') {
        return {
          available: false,
          platform,
          backend: null,
          reason: 'safe-storage-unavailable',
          ...buildLinuxEncryptionFailureRemediation(env),
        };
      }
      return {
        available: false,
        platform,
        backend: null,
        reason: 'safe-storage-unavailable',
        remediationCode: 'os-encryption-unavailable',
        guidance:
          'OS credential encryption (safeStorage) is unavailable; refusing plaintext credential persistence.',
      };
    }

    if (platform === 'linux' && !headlessMode) {
      if (typeof backend.getSelectedStorageBackend !== 'function') {
        return {
          available: false,
          platform,
          backend: null,
          reason: 'weak-linux-backend',
          ...buildLinuxEncryptionFailureRemediation(env),
        };
      }
      const selected = String(backend.getSelectedStorageBackend() ?? '').trim();
      if (
        WEAK_LINUX_STORAGE_BACKENDS.has(selected) ||
        (strictAllowlist && !KNOWN_STRONG_LINUX_STORAGE_BACKENDS.has(selected))
      ) {
        return {
          available: false,
          platform,
          backend: selected || 'unknown',
          reason: 'weak-linux-backend',
          ...buildLinuxEncryptionFailureRemediation(env),
        };
      }
      return {
        available: true,
        platform,
        backend: selected,
        reason: 'ok',
        remediationCode: 'none',
      };
    }

    const selectedLabel =
      typeof backend.getSelectedStorageBackend === 'function'
        ? String(backend.getSelectedStorageBackend() ?? '').trim()
        : '';

    if (headlessMode && selectedLabel && WEAK_LINUX_STORAGE_BACKENDS.has(selectedLabel)) {
      return {
        available: false,
        platform,
        backend: selectedLabel,
        reason: 'weak-linux-backend',
        remediationCode: 'linux-headless-session-only',
        guidance:
          'Injected headless SecretStorageBackendPort reports an unprotected backend; refusing plaintext credential persistence.',
      };
    }

    return {
      available: true,
      platform,
      backend: selectedLabel || (headlessMode ? 'external-kms' : platform),
      reason: 'ok',
      remediationCode: 'none',
    };
  } catch {
    if (headlessMode) {
      return buildHeadlessUnconfiguredDiagnostics(platform);
    }
    if (platform === 'linux') {
      return {
        available: false,
        platform,
        backend: null,
        reason: 'unknown',
        ...buildLinuxEncryptionFailureRemediation(env),
      };
    }
    return {
      available: false,
      platform,
      backend: null,
      reason: 'unknown',
      remediationCode: 'os-encryption-unavailable',
      guidance:
        'OS credential encryption (safeStorage) probe failed; refusing plaintext credential persistence.',
    };
  }
}

/**
 * Helper to encrypt via `encryptStringAsync` (Electron 45+ / KMS) when present,
 * falling back to synchronous `encryptString`.
 */
export async function encryptWithSecretStoragePort(
  backend: SecretStorageBackendPort,
  plainText: string,
): Promise<Buffer> {
  if (typeof backend.encryptStringAsync === 'function') {
    return backend.encryptStringAsync(plainText);
  }
  return backend.encryptString(plainText);
}

/**
 * Helper to decrypt via `decryptStringAsync` (Electron 45+ / KMS) when present,
 * falling back to synchronous `decryptString`.
 */
export async function decryptWithSecretStoragePort(
  backend: SecretStorageBackendPort,
  encrypted: Buffer,
): Promise<string> {
  if (typeof backend.decryptStringAsync === 'function') {
    return backend.decryptStringAsync(encrypted);
  }
  return backend.decryptString(encrypted);
}
