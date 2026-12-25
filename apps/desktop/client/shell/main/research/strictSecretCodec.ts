import { safeStorage } from 'electron';
import {
  StrictSecretVaultError,
  createVaultUnavailableError,
  decryptSecret,
  encryptSecret,
  getOsEncryptionDiagnostics,
  isLegacyElectronSafeStorageBase64,
  isStrongOsEncryptionAvailable,
  isVersionedVaultCiphertext,
} from '@closure/shell-core/security/strictSecretVault';

export type StrictSecretStorage = Pick<
  typeof safeStorage,
  'isEncryptionAvailable' | 'encryptString' | 'decryptString' | 'getSelectedStorageBackend'
>;
export interface StrictSecretCodec {
  available(): boolean;
  encrypt(value: string): string;
  decrypt(value: string): string;
}

/**
 * Shared strict codec backed by unified `StrictSecretVault`.
 * Fail-Closed on unavailable OS encryption and Linux `basic_text` / `unknown` / unrecognized backends;
 * forwards the underlying `StrictSecretVaultError` (`VAULT_WEAK_OS_BACKEND` / `VAULT_ENCRYPTION_UNAVAILABLE`)
 * to `options.unavailable` so callers preserve actionable diagnostics and remediation guidance.
 */
export function createStrictSecretCodec(options: {
  storage?: StrictSecretStorage;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  rejectUnknownBackend?: boolean;
  unavailable(vaultError?: StrictSecretVaultError): Error;
  invalidFormat(): Error;
}): StrictSecretCodec {
  const probeOptions = () => ({
    storage: options.storage,
    platform: options.platform ?? process.platform,
    ...(options.env ? { env: options.env } : {}),
    strictLinuxBackendAllowlist: options.rejectUnknownBackend ?? true,
  });

  return {
    available() {
      return isStrongOsEncryptionAvailable(probeOptions());
    },
    encrypt(value) {
      if (!value) return '';
      try {
        return encryptSecret(value, { ...probeOptions(), rawBase64: true });
      } catch (err) {
        if (err instanceof StrictSecretVaultError) {
          if (err.code === 'VAULT_ENCRYPTION_UNAVAILABLE' || err.code === 'VAULT_WEAK_OS_BACKEND') {
            throw options.unavailable(err);
          }
        }
        throw err;
      }
    },
    decrypt(value) {
      if (!value) return '';
      if (!isVersionedVaultCiphertext(value) && !isLegacyElectronSafeStorageBase64(value)) {
        const diag = getOsEncryptionDiagnostics(probeOptions());
        if (!diag.available) {
          throw options.unavailable(createVaultUnavailableError(diag));
        }
        throw options.invalidFormat();
      }
      try {
        return decryptSecret(value, probeOptions());
      } catch (err) {
        if (err instanceof StrictSecretVaultError) {
          if (err.code === 'VAULT_ENCRYPTION_UNAVAILABLE' || err.code === 'VAULT_WEAK_OS_BACKEND') {
            throw options.unavailable(err);
          }
          if (err.code === 'VAULT_INVALID_CIPHERTEXT') {
            throw options.invalidFormat();
          }
        }
        throw err;
      }
    },
  };
}
