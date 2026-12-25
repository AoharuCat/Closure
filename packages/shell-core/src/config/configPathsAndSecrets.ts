import path from 'node:path';
import type { ModelConfig } from '@closure/shared-contracts';
import { resolveClosureConfigDir } from '../bootstrap/closureUserDirs';
import { invalidateModelConfigCache } from '../ipc/modelConfigCache';
import {
  StrictSecretVaultError,
  decryptSecret,
  encryptSecret,
  getOsEncryptionDiagnostics,
  isStrongOsEncryptionAvailable,
  sessionEphemeralSecrets,
} from '../security/strictSecretVault';

export const DEFAULT_MODEL_CONFIG: ModelConfig = { keys: [] };

let modelDirOverride: string | null = null;
const modelDirChangeListeners: Array<() => void> = [];

/** Allows sibling config modules (e.g. taskModelSlots cache) to reset without import cycles. */
export function registerModelConfigDirChangeListener(listener: () => void): void {
  modelDirChangeListeners.push(listener);
}

export function _setModelConfigDirForTest(dir: string | null) {
  modelDirOverride = dir;
  for (const listener of modelDirChangeListeners) listener();
  invalidateModelConfigCache();
}

/**
 * Model-config dir (default `~/.orison/model`). Exported for sibling sidecar
 * modules (research/searchConfig.ts `search-config.yaml`) so ALL sidecars share
 * one dir resolution — no second copy of the path to drift.
 */
export function getModelDir(): string {
  return modelDirOverride ?? path.join(resolveClosureConfigDir(), 'model');
}

export function _getModelDirForTest(): string {
  return getModelDir();
}

export function getKeysDir(): string {
  return path.join(getModelDir(), 'keys');
}

export function getUserPreferencesPath(): string {
  return path.join(resolveClosureConfigDir(), 'user', 'preferences.yaml');
}

const MODEL_KEY_EPHEMERAL_NAMESPACE = 'model-key';

/**
 * Strict Fail-Closed secret encryption via unified StrictSecretVault.
 * Never degrades to plaintext on disk when OS keyring encryption is unavailable
 * or when Linux falls back to weak `basic_text` / `unknown` backends.
 */
export function encrypt(value: string): string {
  if (!value) return '';
  return encryptSecret(value);
}

/** Whether strong OS-level secret encryption is available (rejects Linux basic_text/unknown). */
export function isApiKeyEncryptionAvailable(): boolean {
  return isStrongOsEncryptionAvailable();
}

/** Diagnostic details for OS keyring availability (for explicit session-only UI prompts). */
export function getApiKeyEncryptionDiagnostics() {
  return getOsEncryptionDiagnostics();
}

/** Explicit session-only RAM secret storage when OS keyring is unavailable (never written to disk). */
export function setEphemeralModelApiKey(keyId: string, apiKey: string): void {
  sessionEphemeralSecrets.set(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId, apiKey);
  invalidateModelConfigCache();
}

export function getEphemeralModelApiKey(keyId: string): string | undefined {
  return sessionEphemeralSecrets.get(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId);
}

export function clearEphemeralModelApiKey(keyId: string): void {
  sessionEphemeralSecrets.delete(MODEL_KEY_EPHEMERAL_NAMESPACE, keyId);
  invalidateModelConfigCache();
}

export { StrictSecretVaultError, invalidateModelConfigCache };

export class SecretDecryptionError extends Error {
  readonly code = 'secret-decryption-failed';

  constructor() {
    super('Stored secret cannot be decrypted by this application profile.');
    this.name = 'SecretDecryptionError';
  }
}

/**
 * Decrypt a StrictSecretVault (`csv1:`) or legacy Electron safeStorage (`v10`/`v11`)
 * secret; legacy hand-edited plaintext YAML values remain readable on read-only paths.
 * Exported for sibling sidecars.
 */
export function decrypt(value: string): string {
  if (!value) return '';
  try {
    return decryptSecret(value, { allowLegacyPlaintextRead: true });
  } catch (err) {
    // Preserve Fail-Closed OS keyring availability / weak-Linux-backend errors
    // (`VAULT_WEAK_OS_BACKEND` / `VAULT_ENCRYPTION_UNAVAILABLE`) with their
    // machine-readable prefix and remediation guidance instead of collapsing
    // them into a generic SecretDecryptionError.
    if (
      err instanceof StrictSecretVaultError &&
      (err.code === 'VAULT_WEAK_OS_BACKEND' || err.code === 'VAULT_ENCRYPTION_UNAVAILABLE')
    ) {
      throw err;
    }
    // Native/vault errors may contain credential material; expose only the typed,
    // static refusal, with no ciphertext or native error attached.
    throw new SecretDecryptionError();
  }
}
