import { getHostPlatformAdapter } from '../platform/adapter';

/**
 * OS keyring availability probing, Linux Fail-Closed allowlist enforcement, and
 * machine-readable error/remediation diagnostics for `StrictSecretVault`.
 */

const WEAK_LINUX_STORAGE_BACKENDS = new Set(['', 'basic_text', 'unknown']);
const KNOWN_STRONG_LINUX_STORAGE_BACKENDS = new Set([
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
]);

export interface StrictSecretStorageBackend {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

export type StrictSecretVaultErrorCode =
  | 'VAULT_ENCRYPTION_UNAVAILABLE'
  | 'VAULT_WEAK_OS_BACKEND'
  | 'VAULT_DECRYPTION_FAILED'
  | 'VAULT_INVALID_CIPHERTEXT'
  | 'VAULT_SYMLINK_REJECTED'
  | 'VAULT_FILE_UNSAFE'
  | 'VAULT_FILE_TOO_LARGE'
  | 'VAULT_IO_FAILED'
  | 'VAULT_SECRET_LEAK_DETECTED';

const MACHINE_PREFIXED_ERROR_CODES = new Set<StrictSecretVaultErrorCode>([
  'VAULT_WEAK_OS_BACKEND',
  'VAULT_ENCRYPTION_UNAVAILABLE',
]);

export class StrictSecretVaultError extends Error {
  readonly code: StrictSecretVaultErrorCode;

  constructor(code: StrictSecretVaultErrorCode, message: string) {
    // Deliberately omit `cause` and never interpolate ciphertext or native error
    // text, because OS keyring / provider errors can echo credential material.
    // Embed a stable machine-readable prefix for availability/weak-backend codes
    // so Electron `ipcMain.handle` error serialization (which strips `.code`)
    // preserves exact diagnostics for renderer UI.
    const formattedMessage =
      MACHINE_PREFIXED_ERROR_CODES.has(code) && !message.startsWith(`[${code}]`)
        ? `[${code}] ${message}`
        : message;
    super(formattedMessage);
    this.name = 'StrictSecretVaultError';
    this.code = code;
  }
}

export interface OsEncryptionProbeOptions {
  readonly storage?: StrictSecretStorageBackend;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * When true (default), Linux backends outside the known strong keyring allowlist
   * (`gnome_libsecret`, `kwallet`, `kwallet5`, `kwallet6`) are rejected Fail-Closed.
   */
  readonly strictLinuxBackendAllowlist?: boolean;
}

export type OsEncryptionDiagnosticsReason =
  'ok' | 'safe-storage-unavailable' | 'weak-linux-backend' | 'unknown';

export type OsEncryptionRemediationCode =
  | 'none'
  | 'linux-keyring-unlock-required'
  | 'linux-headless-session-only'
  | 'os-encryption-unavailable';

export interface OsEncryptionDiagnostics {
  readonly available: boolean;
  readonly platform: NodeJS.Platform;
  readonly backend: string | null;
  readonly reason: OsEncryptionDiagnosticsReason;
  readonly remediationCode: OsEncryptionRemediationCode;
  readonly guidance?: string;
}

export function resolveStorageBackend(
  override?: StrictSecretStorageBackend,
): StrictSecretStorageBackend | undefined {
  if (override) return override;
  try {
    return getHostPlatformAdapter().credentials.getSecretStorageBackend();
  } catch {
    return undefined;
  }
}

function isLinuxHeadlessSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
}

function buildLinuxFailureRemediation(env: NodeJS.ProcessEnv = process.env): {
  readonly remediationCode: 'linux-headless-session-only' | 'linux-keyring-unlock-required';
  readonly guidance: string;
} {
  if (isLinuxHeadlessSession(env)) {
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

/**
 * Inspect strong OS keyring availability without throwing.
 * On Linux, defaults to strict Fail-Closed allowlist (`gnome_libsecret`, `kwallet`,
 * `kwallet5`, `kwallet6`), rejecting `basic_text`, `unknown`, empty, missing getter,
 * or any unrecognized backend, and returns actionable remediation metadata.
 */
export function getOsEncryptionDiagnostics(
  options: OsEncryptionProbeOptions = {},
): OsEncryptionDiagnostics {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const strictAllowlist = options.strictLinuxBackendAllowlist ?? true;
  try {
    const backend = resolveStorageBackend(options.storage);
    if (!backend || typeof backend.isEncryptionAvailable !== 'function') {
      if (platform === 'linux') {
        return {
          available: false,
          platform,
          backend: null,
          reason: 'safe-storage-unavailable',
          ...buildLinuxFailureRemediation(env),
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
      if (platform === 'linux') {
        return {
          available: false,
          platform,
          backend: null,
          reason: 'safe-storage-unavailable',
          ...buildLinuxFailureRemediation(env),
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
    if (platform === 'linux') {
      if (typeof backend.getSelectedStorageBackend !== 'function') {
        return {
          available: false,
          platform,
          backend: null,
          reason: 'weak-linux-backend',
          ...buildLinuxFailureRemediation(env),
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
          ...buildLinuxFailureRemediation(env),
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
    return {
      available: true,
      platform,
      backend: platform,
      reason: 'ok',
      remediationCode: 'none',
    };
  } catch {
    if (platform === 'linux') {
      return {
        available: false,
        platform,
        backend: null,
        reason: 'unknown',
        ...buildLinuxFailureRemediation(env),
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

/** Build a machine-prefixed `StrictSecretVaultError` directly from failed diagnostics. */
export function createVaultUnavailableError(diag: OsEncryptionDiagnostics): StrictSecretVaultError {
  if (diag.reason === 'weak-linux-backend') {
    return new StrictSecretVaultError(
      'VAULT_WEAK_OS_BACKEND',
      diag.guidance ??
        'OS keyring is using an unprotected Linux backend (basic_text/unknown); refusing plaintext credential persistence.',
    );
  }
  return new StrictSecretVaultError(
    'VAULT_ENCRYPTION_UNAVAILABLE',
    diag.guidance ??
      'OS credential encryption (safeStorage) is unavailable; refusing plaintext credential persistence.',
  );
}

/**
 * Returns true ONLY when a strong OS-backed credential encryption backend is
 * available (DPAPI on Windows, Keychain on macOS, real keyring on Linux).
 * Linux `basic_text`, `unknown`, and unrecognized backends are strictly rejected by default.
 */
export function isStrongOsEncryptionAvailable(options: OsEncryptionProbeOptions = {}): boolean {
  return getOsEncryptionDiagnostics(options).available;
}

export function requireStrongBackend(
  options: OsEncryptionProbeOptions = {},
): StrictSecretStorageBackend {
  const diag = getOsEncryptionDiagnostics(options);
  if (!diag.available) {
    throw createVaultUnavailableError(diag);
  }
  const backend = resolveStorageBackend(options.storage);
  if (
    !backend ||
    typeof backend.encryptString !== 'function' ||
    typeof backend.decryptString !== 'function'
  ) {
    throw new StrictSecretVaultError(
      'VAULT_ENCRYPTION_UNAVAILABLE',
      'OS credential encryption backend is incomplete; refusing plaintext credential persistence.',
    );
  }
  return backend;
}
