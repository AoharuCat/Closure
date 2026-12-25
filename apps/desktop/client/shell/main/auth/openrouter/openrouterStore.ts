import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  openRouterDecisionModelSchema,
  openRouterSnapshotSchema,
  type OpenRouterAuthStatus,
  type OpenRouterDecisionModel,
  type OpenRouterErrorCode,
  type OpenRouterSnapshot,
} from '@closure/shared-contracts';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  StrictSecretVaultError,
  createVaultUnavailableError,
  decryptSecret,
  encryptSecret,
  getOsEncryptionDiagnostics,
  isStrongOsEncryptionAvailable,
  readVaultFileSync,
  writeVaultFileSync,
} from '@closure/shell-core/security/strictSecretVault';

export const OPENROUTER_STORE_FILENAME = 'openrouter-oauth.json';
const MAX_STORE_FILE_BYTES = 4 * 1024 * 1024;

export class OpenRouterStoreError extends Error {
  readonly code: Extract<OpenRouterErrorCode, 'storage-unavailable' | 'storage-failed'>;

  constructor(
    code: Extract<OpenRouterErrorCode, 'storage-unavailable' | 'storage-failed'>,
    message: string,
  ) {
    super(message);
    this.name = 'OpenRouterStoreError';
    this.code = code;
  }
}

const persistedOpenRouterRecordSchema = z.object({
  version: z.literal(1).default(1),
  encryptedApiKey: z.string().min(1).optional(),
  connectedKeyId: z.string().min(1).optional(),
  keyLabel: z.string().min(1).optional(),
  endpoint: z.string().url().default(OPENROUTER_DECISIONS_DEFAULT_ENDPOINT),
  creditLimitUsd: z.number().min(0).finite().nullable().optional(),
  creditRemainingUsd: z.number().finite().nullable().optional(),
  isFreeTier: z.boolean().optional(),
  models: z.array(openRouterDecisionModelSchema).default([]),
  lastSyncedAt: z.string().datetime({ offset: true }).optional(),
});

type PersistedOpenRouterRecord = z.infer<typeof persistedOpenRouterRecordSchema>;

export interface OpenRouterStoreMetadata {
  hasStoredKey: boolean;
  connectedKeyId?: string;
  keyLabel?: string;
  endpoint: string;
  creditLimitUsd?: number | null;
  creditRemainingUsd?: number | null;
  isFreeTier?: boolean;
  models: OpenRouterDecisionModel[];
  lastSyncedAt?: string;
}

export interface OpenRouterSaveAuthorizedInput {
  apiKey: string;
  connectedKeyId?: string;
  keyLabel?: string;
  endpoint?: string;
  creditLimitUsd?: number | null;
  creditRemainingUsd?: number | null;
  isFreeTier?: boolean;
  models?: OpenRouterDecisionModel[];
  lastSyncedAt?: string;
}

export interface OpenRouterMetadataPatch {
  connectedKeyId?: string;
  keyLabel?: string;
  endpoint?: string;
  creditLimitUsd?: number | null;
  creditRemainingUsd?: number | null;
  isFreeTier?: boolean;
  models?: OpenRouterDecisionModel[];
  lastSyncedAt?: string;
}

export interface OpenRouterStoreOptions {
  modelDir?: string | (() => string);
  encrypt?: (plaintext: string) => string;
  decrypt?: (ciphertext: string) => string;
  isEncryptionAvailable?: () => boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** Scrub OpenRouter secret tokens and Bearer credentials from any public string. */
export function sanitizeOpenRouterText(value: string, knownSecret?: string | null): string {
  let sanitized = value;
  if (knownSecret && knownSecret.trim().length > 0) {
    sanitized = sanitized.split(knownSecret).join('[REDACTED]');
    sanitized = sanitized.split(knownSecret.trim()).join('[REDACTED]');
  }
  sanitized = sanitized.replace(/sk-or-[A-Za-z0-9._-]+/gi, '[REDACTED]');
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  return sanitized;
}

function sanitizeDecisionModel(
  model: OpenRouterDecisionModel,
  knownSecret?: string | null,
): OpenRouterDecisionModel {
  return {
    ...model,
    name: sanitizeOpenRouterText(model.name, knownSecret),
    ...(model.description !== undefined
      ? { description: sanitizeOpenRouterText(model.description, knownSecret) }
      : {}),
  };
}

function defaultModelDir(): string {
  return path.join(resolveClosureConfigDir(), 'model');
}

export class OpenRouterStore {
  private readonly resolveModelDir: () => string;
  private readonly encryptFn: (plaintext: string) => string;
  private readonly decryptFn: (ciphertext: string) => string;
  private readonly encryptionAvailableFn: () => boolean;
  private readonly hasCustomAvailabilityCheck: boolean;
  private readonly vaultProbeOptions: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
  };

  constructor(options: OpenRouterStoreOptions = {}) {
    const dirOption = options.modelDir;
    this.resolveModelDir =
      typeof dirOption === 'function'
        ? dirOption
        : typeof dirOption === 'string'
          ? () => dirOption
          : defaultModelDir;

    this.vaultProbeOptions = {
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.env ? { env: options.env } : {}),
    };
    this.hasCustomAvailabilityCheck = Boolean(options.isEncryptionAvailable);

    const hasCustomCodec = Boolean(options.encrypt && options.decrypt);
    this.encryptionAvailableFn =
      options.isEncryptionAvailable ??
      (hasCustomCodec ? () => true : () => isStrongOsEncryptionAvailable(this.vaultProbeOptions));

    this.encryptFn =
      options.encrypt ??
      ((plaintext: string) => {
        if (!this.encryptionAvailableFn()) {
          throw this.buildStorageUnavailableError();
        }
        try {
          return encryptSecret(plaintext, this.vaultProbeOptions);
        } catch (err) {
          if (
            err instanceof StrictSecretVaultError &&
            (err.code === 'VAULT_ENCRYPTION_UNAVAILABLE' || err.code === 'VAULT_WEAK_OS_BACKEND')
          ) {
            throw new OpenRouterStoreError('storage-unavailable', err.message);
          }
          throw new OpenRouterStoreError('storage-failed', 'Failed to encrypt OpenRouter API key.');
        }
      });

    this.decryptFn =
      options.decrypt ??
      ((ciphertext: string) => {
        if (!this.encryptionAvailableFn()) {
          throw this.buildStorageUnavailableError();
        }
        try {
          return decryptSecret(ciphertext, {
            ...this.vaultProbeOptions,
            acceptLegacyRawBase64: true,
          });
        } catch (err) {
          if (
            err instanceof StrictSecretVaultError &&
            (err.code === 'VAULT_ENCRYPTION_UNAVAILABLE' || err.code === 'VAULT_WEAK_OS_BACKEND')
          ) {
            throw new OpenRouterStoreError('storage-unavailable', err.message);
          }
          throw new OpenRouterStoreError(
            'storage-failed',
            'Stored OpenRouter credential payload is malformed.',
          );
        }
      });
  }

  private buildStorageUnavailableError(): OpenRouterStoreError {
    if (!this.hasCustomAvailabilityCheck) {
      const diag = getOsEncryptionDiagnostics(this.vaultProbeOptions);
      if (!diag.available) {
        return new OpenRouterStoreError(
          'storage-unavailable',
          createVaultUnavailableError(diag).message,
        );
      }
    }
    return new OpenRouterStoreError(
      'storage-unavailable',
      '[VAULT_ENCRYPTION_UNAVAILABLE] OS credential encryption (safeStorage) is unavailable.',
    );
  }

  getFilePath(): string {
    return path.join(this.resolveModelDir(), OPENROUTER_STORE_FILENAME);
  }

  private readRawRecord(): PersistedOpenRouterRecord | null {
    const filePath = this.getFilePath();
    try {
      const content = readVaultFileSync(filePath, { maxBytes: MAX_STORE_FILE_BYTES });
      if (content === null) return null;
      const rawJson = JSON.parse(content) as unknown;
      return persistedOpenRouterRecordSchema.parse(rawJson);
    } catch (error) {
      if (error instanceof OpenRouterStoreError) throw error;
      if (
        error instanceof StrictSecretVaultError &&
        (error.code === 'VAULT_SYMLINK_REJECTED' ||
          error.code === 'VAULT_FILE_UNSAFE' ||
          error.code === 'VAULT_FILE_TOO_LARGE')
      ) {
        throw new OpenRouterStoreError(
          'storage-failed',
          'OpenRouter OAuth store file failed safety checks.',
        );
      }
      throw new OpenRouterStoreError(
        'storage-failed',
        'Failed to read OpenRouter OAuth store file.',
      );
    }
  }

  private writeRawRecord(record: PersistedOpenRouterRecord): void {
    const validated = persistedOpenRouterRecordSchema.parse(record);
    const filePath = this.getFilePath();
    try {
      writeVaultFileSync(filePath, JSON.stringify(validated, null, 2));
    } catch (error) {
      if (error instanceof OpenRouterStoreError) throw error;
      throw new OpenRouterStoreError(
        'storage-failed',
        'Failed to persist OpenRouter OAuth store file.',
      );
    }
  }

  readMetadata(): OpenRouterStoreMetadata {
    const record = this.readRawRecord();
    if (!record) {
      return {
        hasStoredKey: false,
        endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        models: [],
      };
    }
    const sanitizedLabel = record.keyLabel ? sanitizeOpenRouterText(record.keyLabel) : undefined;
    return {
      hasStoredKey: Boolean(record.encryptedApiKey),
      ...(record.connectedKeyId ? { connectedKeyId: record.connectedKeyId } : {}),
      ...(sanitizedLabel ? { keyLabel: sanitizedLabel } : {}),
      endpoint: record.endpoint,
      ...(record.creditLimitUsd !== undefined ? { creditLimitUsd: record.creditLimitUsd } : {}),
      ...(record.creditRemainingUsd !== undefined
        ? { creditRemainingUsd: record.creditRemainingUsd }
        : {}),
      ...(record.isFreeTier !== undefined ? { isFreeTier: record.isFreeTier } : {}),
      models: record.models.map((m) => sanitizeDecisionModel(m)),
      ...(record.lastSyncedAt ? { lastSyncedAt: record.lastSyncedAt } : {}),
    };
  }

  /** Decrypt and return the raw OpenRouter API key for main-process internal use only. */
  readApiKey(): string | null {
    const record = this.readRawRecord();
    if (!record?.encryptedApiKey) return null;
    if (!this.encryptionAvailableFn()) {
      throw this.buildStorageUnavailableError();
    }
    try {
      const decrypted = this.decryptFn(record.encryptedApiKey).trim();
      if (!decrypted) {
        throw new OpenRouterStoreError('storage-failed', 'Decrypted OpenRouter API key was empty.');
      }
      return decrypted;
    } catch (error) {
      if (error instanceof OpenRouterStoreError) throw error;
      if (
        error instanceof StrictSecretVaultError &&
        (error.code === 'VAULT_ENCRYPTION_UNAVAILABLE' || error.code === 'VAULT_WEAK_OS_BACKEND')
      ) {
        throw new OpenRouterStoreError('storage-unavailable', error.message);
      }
      throw new OpenRouterStoreError(
        'storage-failed',
        'Stored OpenRouter API key could not be decrypted.',
      );
    }
  }

  saveAuthorizedKey(input: OpenRouterSaveAuthorizedInput): OpenRouterStoreMetadata {
    const rawKey = input.apiKey.trim();
    if (!rawKey) {
      throw new OpenRouterStoreError('storage-failed', 'Cannot store an empty OpenRouter API key.');
    }
    if (!this.encryptionAvailableFn()) {
      throw this.buildStorageUnavailableError();
    }

    let encryptedApiKey: string;
    try {
      encryptedApiKey = this.encryptFn(rawKey);
      if (!encryptedApiKey || this.decryptFn(encryptedApiKey) !== rawKey) {
        throw new OpenRouterStoreError(
          'storage-failed',
          'Encrypted OpenRouter API key failed round-trip verification.',
        );
      }
    } catch (error) {
      if (error instanceof OpenRouterStoreError) throw error;
      if (
        error instanceof StrictSecretVaultError &&
        (error.code === 'VAULT_ENCRYPTION_UNAVAILABLE' || error.code === 'VAULT_WEAK_OS_BACKEND')
      ) {
        throw new OpenRouterStoreError('storage-unavailable', error.message);
      }
      throw new OpenRouterStoreError('storage-failed', 'Failed to encrypt OpenRouter API key.');
    }

    const previous = this.readRawRecord();
    const cleanLabel =
      input.keyLabel !== undefined
        ? sanitizeOpenRouterText(input.keyLabel.trim(), rawKey)
        : previous?.keyLabel
          ? sanitizeOpenRouterText(previous.keyLabel, rawKey)
          : undefined;
    const models = (input.models ?? previous?.models ?? []).map((m) =>
      sanitizeDecisionModel(m, rawKey),
    );

    const nextRecord: PersistedOpenRouterRecord = {
      version: 1,
      encryptedApiKey,
      ...((input.connectedKeyId ?? previous?.connectedKeyId)
        ? { connectedKeyId: input.connectedKeyId ?? previous?.connectedKeyId }
        : {}),
      ...(cleanLabel ? { keyLabel: cleanLabel } : {}),
      endpoint: input.endpoint ?? previous?.endpoint ?? OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
      ...(input.creditLimitUsd !== undefined
        ? { creditLimitUsd: input.creditLimitUsd }
        : previous?.creditLimitUsd !== undefined
          ? { creditLimitUsd: previous.creditLimitUsd }
          : {}),
      ...(input.creditRemainingUsd !== undefined
        ? { creditRemainingUsd: input.creditRemainingUsd }
        : previous?.creditRemainingUsd !== undefined
          ? { creditRemainingUsd: previous.creditRemainingUsd }
          : {}),
      ...(input.isFreeTier !== undefined
        ? { isFreeTier: input.isFreeTier }
        : previous?.isFreeTier !== undefined
          ? { isFreeTier: previous.isFreeTier }
          : {}),
      models,
      ...((input.lastSyncedAt ?? previous?.lastSyncedAt)
        ? { lastSyncedAt: input.lastSyncedAt ?? previous?.lastSyncedAt }
        : {}),
    };

    this.writeRawRecord(nextRecord);
    return this.readMetadata();
  }

  updateMetadata(patch: OpenRouterMetadataPatch): OpenRouterStoreMetadata {
    const previous = this.readRawRecord();
    const cleanLabel =
      patch.keyLabel !== undefined
        ? sanitizeOpenRouterText(patch.keyLabel.trim())
        : previous?.keyLabel;
    const models = (patch.models ?? previous?.models ?? []).map((m) => sanitizeDecisionModel(m));

    const nextRecord: PersistedOpenRouterRecord = {
      version: 1,
      ...(previous?.encryptedApiKey ? { encryptedApiKey: previous.encryptedApiKey } : {}),
      ...((patch.connectedKeyId ?? previous?.connectedKeyId)
        ? { connectedKeyId: patch.connectedKeyId ?? previous?.connectedKeyId }
        : {}),
      ...(cleanLabel ? { keyLabel: cleanLabel } : {}),
      endpoint: patch.endpoint ?? previous?.endpoint ?? OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
      ...(patch.creditLimitUsd !== undefined
        ? { creditLimitUsd: patch.creditLimitUsd }
        : previous?.creditLimitUsd !== undefined
          ? { creditLimitUsd: previous.creditLimitUsd }
          : {}),
      ...(patch.creditRemainingUsd !== undefined
        ? { creditRemainingUsd: patch.creditRemainingUsd }
        : previous?.creditRemainingUsd !== undefined
          ? { creditRemainingUsd: previous.creditRemainingUsd }
          : {}),
      ...(patch.isFreeTier !== undefined
        ? { isFreeTier: patch.isFreeTier }
        : previous?.isFreeTier !== undefined
          ? { isFreeTier: previous.isFreeTier }
          : {}),
      models,
      ...((patch.lastSyncedAt ?? previous?.lastSyncedAt)
        ? { lastSyncedAt: patch.lastSyncedAt ?? previous?.lastSyncedAt }
        : {}),
    };

    this.writeRawRecord(nextRecord);
    return this.readMetadata();
  }

  clear(): void {
    const filePath = this.getFilePath();
    if (existsSync(filePath)) {
      rmSync(filePath, { force: true });
    }
  }

  toSnapshot(
    overrides: {
      status?: OpenRouterAuthStatus;
      attemptId?: string;
      errorCode?: OpenRouterErrorCode;
      error?: string;
      modelsOverride?: OpenRouterDecisionModel[];
    } = {},
  ): OpenRouterSnapshot {
    let metadata: OpenRouterStoreMetadata;
    let storeFailure: OpenRouterStoreError | undefined;
    try {
      metadata = this.readMetadata();
    } catch (err) {
      storeFailure =
        err instanceof OpenRouterStoreError
          ? err
          : new OpenRouterStoreError('storage-failed', 'Failed to read OpenRouter store.');
      metadata = {
        hasStoredKey: false,
        endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        models: [],
      };
    }

    const effectiveErrorCode = overrides.errorCode ?? storeFailure?.code;
    const rawError = overrides.error ?? storeFailure?.message;
    const sanitizedError = rawError ? sanitizeOpenRouterText(rawError) : undefined;

    const status: OpenRouterAuthStatus =
      overrides.status ??
      (overrides.attemptId
        ? 'signing-in'
        : storeFailure
          ? 'error'
          : metadata.hasStoredKey
            ? 'connected'
            : effectiveErrorCode
              ? 'error'
              : 'disconnected');

    const models = (overrides.modelsOverride ?? metadata.models).map((m) =>
      sanitizeDecisionModel(m),
    );

    const candidate: OpenRouterSnapshot = openRouterSnapshotSchema.parse({
      status,
      ...(metadata.connectedKeyId ? { connectedKeyId: metadata.connectedKeyId } : {}),
      ...(metadata.keyLabel ? { keyLabel: sanitizeOpenRouterText(metadata.keyLabel) } : {}),
      endpoint: metadata.endpoint,
      hasStoredKey: metadata.hasStoredKey,
      ...(overrides.attemptId ? { attemptId: overrides.attemptId } : {}),
      ...(metadata.creditLimitUsd !== undefined ? { creditLimitUsd: metadata.creditLimitUsd } : {}),
      ...(metadata.creditRemainingUsd !== undefined
        ? { creditRemainingUsd: metadata.creditRemainingUsd }
        : {}),
      ...(metadata.isFreeTier !== undefined ? { isFreeTier: metadata.isFreeTier } : {}),
      models,
      ...(metadata.lastSyncedAt ? { lastSyncedAt: metadata.lastSyncedAt } : {}),
      ...(effectiveErrorCode ? { errorCode: effectiveErrorCode } : {}),
      ...(sanitizedError ? { error: sanitizedError } : {}),
    });

    // Hard post-condition: no OpenRouter secret prefix may ever appear in a snapshot.
    if (/sk-or-[A-Za-z0-9._-]+/i.test(JSON.stringify(candidate))) {
      throw new OpenRouterStoreError('storage-failed', 'Snapshot redaction invariant violated.');
    }

    return candidate;
  }
}
