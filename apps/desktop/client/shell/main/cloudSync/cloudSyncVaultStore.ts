import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CloudSyncAuthInput,
  CloudSyncBackendKind,
  CloudSyncErrorCode,
  CloudSyncGlobalScopes,
  CloudSyncS3ConfigInput,
  CloudSyncSettingsCommand,
  CloudSyncSettingsDto,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import yaml from 'yaml';
import { resolveClosureConfigDir } from '../bootstrap/closureUserDirs';
import {
  type StrictSecretVault,
  assertNoSecretLeakInDto,
  strictSecretVault,
} from '../security/strictSecretVault';
import { classifyEndpoint } from './cloudSyncNetworkGuard';
import { CLOUD_SYNC_SCHEMA_VERSION, CloudSyncError, type S3Credentials } from './types';

export const CLOUD_SYNC_DIR_NAME = 'cloud-sync';
export const CLOUD_SYNC_CONFIG_FILENAME = 'config.yaml';
export const CLOUD_SYNC_VAULT_FILENAME = 'credentials.vault.json';
export const DEFAULT_SNAPSHOT_RETENTION_COUNT = 30;

export const CLOUD_SYNC_FORBIDDEN_DTO_KEYS: ReadonlySet<string> = new Set([
  'password',
  'proxyPassword',
  'encryptedPassword',
  'rawToken',
  'rawKey',
  'apiKey',
  'encryptedApiKey',
  'refreshToken',
  'accessToken',
  'secretAccessKey',
  'encryptedSecretAccessKey',
  'sessionToken',
  'accessKeyId',
  'credentials',
]);

export interface StoredCloudSyncS3Config {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly prefix: string;
  readonly forcePathStyle: boolean;
  readonly allowInsecureHttp: boolean;
}

export interface StoredCloudSyncConfig {
  readonly schemaVersion: 1;
  readonly enabled: boolean;
  readonly backend: CloudSyncBackendKind;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly autoSync: boolean;
  readonly dailyAutoSnapshot: boolean;
  readonly snapshotRetentionCount: number;
  readonly s3: StoredCloudSyncS3Config;
  readonly globalScopes: CloudSyncGlobalScopes;
  readonly lastGlobalSyncAt?: string;
  readonly lastErrorCode?: CloudSyncErrorCode;
  readonly lastErrorMessage?: string;
}

interface EncryptedVaultRecord {
  readonly schemaVersion: 1;
  readonly encryptedAccessKeyId: string;
  readonly encryptedSecretAccessKey: string;
  readonly encryptedSessionToken?: string;
  readonly accessKeyIdHint?: string;
  readonly updatedAt: string;
}

export interface StoredCredentialsSummary {
  readonly hasStoredSecret: boolean;
  readonly accessKeyIdHint?: string;
}

export interface CloudSyncVaultStoreOptions {
  readonly configDir?: string;
  readonly vault?: StrictSecretVault;
  readonly hostname?: () => string;
}

export function createDefaultGlobalScopes(): CloudSyncGlobalScopes {
  return {
    preferences: true,
    presetHub: true,
    taskModels: true,
    authorHindsight: false,
    tavernCompat: false,
  };
}

export function maskAccessKeyId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= 6 ? '***' : `${trimmed.slice(0, 4)}…${trimmed.slice(-2)}`;
}

export function createDefaultCloudSyncConfig(hostname?: () => string): StoredCloudSyncConfig {
  const resolvedHost = (hostname?.() ?? os.hostname() ?? 'Closure').trim() || 'Closure';
  return {
    schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
    enabled: false,
    backend: 's3',
    deviceId: randomUUID(),
    deviceName: resolvedHost.slice(0, 128),
    autoSync: true,
    dailyAutoSnapshot: true,
    snapshotRetentionCount: DEFAULT_SNAPSHOT_RETENTION_COUNT,
    s3: {
      endpoint: '',
      region: 'auto',
      bucket: '',
      prefix: '',
      forcePathStyle: true,
      allowInsecureHttp: false,
    },
    globalScopes: createDefaultGlobalScopes(),
  };
}

function normalizeS3Config(input?: Partial<CloudSyncS3ConfigInput>): StoredCloudSyncS3Config {
  return {
    endpoint: typeof input?.endpoint === 'string' ? input.endpoint.trim() : '',
    region: typeof input?.region === 'string' && input.region.trim() ? input.region.trim() : 'auto',
    bucket: typeof input?.bucket === 'string' ? input.bucket.trim() : '',
    prefix: typeof input?.prefix === 'string' ? input.prefix.trim() : '',
    forcePathStyle: typeof input?.forcePathStyle === 'boolean' ? input.forcePathStyle : true,
    allowInsecureHttp:
      typeof input?.allowInsecureHttp === 'boolean' ? input.allowInsecureHttp : false,
  };
}

function normalizeGlobalScopes(input?: Partial<CloudSyncGlobalScopes>): CloudSyncGlobalScopes {
  const d = createDefaultGlobalScopes();
  return {
    preferences: typeof input?.preferences === 'boolean' ? input.preferences : d.preferences,
    presetHub: typeof input?.presetHub === 'boolean' ? input.presetHub : d.presetHub,
    taskModels: typeof input?.taskModels === 'boolean' ? input.taskModels : d.taskModels,
    authorHindsight:
      typeof input?.authorHindsight === 'boolean' ? input.authorHindsight : d.authorHindsight,
    tavernCompat: typeof input?.tavernCompat === 'boolean' ? input.tavernCompat : d.tavernCompat,
  };
}

export function toPublicSettingsDto(
  config: StoredCloudSyncConfig,
  credSummary: StoredCredentialsSummary,
  knownSecrets?: readonly string[],
): CloudSyncSettingsDto {
  const dto: CloudSyncSettingsDto = {
    enabled: config.enabled,
    backend: config.backend,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    autoSync: config.autoSync,
    dailyAutoSnapshot: config.dailyAutoSnapshot,
    snapshotRetentionCount: config.snapshotRetentionCount,
    s3: {
      ...config.s3,
      hasStoredSecret: credSummary.hasStoredSecret,
      ...(credSummary.accessKeyIdHint ? { accessKeyIdHint: credSummary.accessKeyIdHint } : {}),
      endpointClass: classifyEndpoint(config.s3.endpoint),
    },
    globalScopes: { ...config.globalScopes },
    ...(config.lastGlobalSyncAt ? { lastGlobalSyncAt: config.lastGlobalSyncAt } : {}),
    ...(config.lastErrorCode ? { lastErrorCode: config.lastErrorCode } : {}),
    ...(config.lastErrorMessage ? { lastErrorMessage: config.lastErrorMessage } : {}),
  };
  assertNoSecretLeakInDto(dto, { forbiddenKeys: CLOUD_SYNC_FORBIDDEN_DTO_KEYS, knownSecrets });
  return dto;
}

export class CloudSyncVaultStore {
  private readonly configDirOverride?: string;
  private readonly vault: StrictSecretVault;
  private readonly hostnameFn: () => string;

  constructor(options: CloudSyncVaultStoreOptions = {}) {
    this.configDirOverride = options.configDir;
    this.vault = options.vault ?? strictSecretVault;
    this.hostnameFn = options.hostname ?? (() => os.hostname());
  }

  getSyncDir(): string {
    return path.join(
      path.resolve(this.configDirOverride ?? resolveClosureConfigDir()),
      CLOUD_SYNC_DIR_NAME,
    );
  }
  getConfigPath(): string {
    return path.join(this.getSyncDir(), CLOUD_SYNC_CONFIG_FILENAME);
  }
  getVaultPath(): string {
    return path.join(this.getSyncDir(), CLOUD_SYNC_VAULT_FILENAME);
  }
  isVaultAvailable(): boolean {
    return this.vault.isAvailable();
  }

  readConfig(): StoredCloudSyncConfig {
    const configPath = this.getConfigPath();
    if (!existsSync(configPath)) return createDefaultCloudSyncConfig(this.hostnameFn);
    try {
      const parsed = yaml.parse(
        decodeFileToUtf8(readFileSync(configPath)),
      ) as Partial<StoredCloudSyncConfig> | null;
      if (!parsed || typeof parsed !== 'object')
        return createDefaultCloudSyncConfig(this.hostnameFn);
      const d = createDefaultCloudSyncConfig(this.hostnameFn);
      const ret = parsed.snapshotRetentionCount;
      return {
        schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : d.enabled,
        backend: 's3',
        deviceId:
          typeof parsed.deviceId === 'string' && parsed.deviceId.trim()
            ? parsed.deviceId.trim()
            : d.deviceId,
        deviceName:
          typeof parsed.deviceName === 'string' && parsed.deviceName.trim()
            ? parsed.deviceName.trim().slice(0, 128)
            : d.deviceName,
        autoSync: typeof parsed.autoSync === 'boolean' ? parsed.autoSync : d.autoSync,
        dailyAutoSnapshot:
          typeof parsed.dailyAutoSnapshot === 'boolean'
            ? parsed.dailyAutoSnapshot
            : d.dailyAutoSnapshot,
        snapshotRetentionCount:
          typeof ret === 'number' && Number.isInteger(ret) && ret >= 1 && ret <= 365
            ? ret
            : d.snapshotRetentionCount,
        s3: normalizeS3Config(parsed.s3),
        globalScopes: normalizeGlobalScopes(parsed.globalScopes),
        ...(typeof parsed.lastGlobalSyncAt === 'string'
          ? { lastGlobalSyncAt: parsed.lastGlobalSyncAt }
          : {}),
        ...(typeof parsed.lastErrorCode === 'string'
          ? { lastErrorCode: parsed.lastErrorCode as CloudSyncErrorCode }
          : {}),
        ...(typeof parsed.lastErrorMessage === 'string'
          ? { lastErrorMessage: parsed.lastErrorMessage }
          : {}),
      };
    } catch {
      return createDefaultCloudSyncConfig(this.hostnameFn);
    }
  }

  writeConfig(config: StoredCloudSyncConfig): void {
    const dir = this.getSyncDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(this.getConfigPath(), yaml.stringify(config, { lineWidth: 120 }), 'utf8');
  }

  private readVaultRecord(): EncryptedVaultRecord | null {
    const vaultPath = this.getVaultPath();
    try {
      const raw = this.vault.readFileSync(vaultPath);
      if (raw === null) return null;
      const parsed = JSON.parse(raw) as Partial<EncryptedVaultRecord> | null;
      if (
        !parsed ||
        parsed.schemaVersion !== CLOUD_SYNC_SCHEMA_VERSION ||
        typeof parsed.encryptedAccessKeyId !== 'string' ||
        typeof parsed.encryptedSecretAccessKey !== 'string'
      ) {
        return null;
      }
      return parsed as EncryptedVaultRecord;
    } catch {
      return null;
    }
  }

  getCredentialsSummary(): StoredCredentialsSummary {
    const rec = this.readVaultRecord();
    if (!rec) return { hasStoredSecret: false };
    return {
      hasStoredSecret: Boolean(rec.encryptedAccessKeyId && rec.encryptedSecretAccessKey),
      ...(rec.accessKeyIdHint ? { accessKeyIdHint: rec.accessKeyIdHint } : {}),
    };
  }

  readCredentials(): S3Credentials | null {
    const rec = this.readVaultRecord();
    if (!rec) return null;
    if (!this.vault.isAvailable()) {
      throw new CloudSyncError(
        'vault-unavailable',
        'OS credential vault is unavailable; encrypted cloud sync credentials cannot be decrypted.',
      );
    }
    try {
      const sessionToken = rec.encryptedSessionToken
        ? this.vault.decryptSecret(rec.encryptedSessionToken)
        : undefined;
      return {
        accessKeyId: this.vault.decryptSecret(rec.encryptedAccessKeyId),
        secretAccessKey: this.vault.decryptSecret(rec.encryptedSecretAccessKey),
        ...(sessionToken ? { sessionToken } : {}),
      };
    } catch (cause) {
      throw new CloudSyncError(
        'vault-unavailable',
        'Failed to decrypt stored cloud sync credentials.',
        { cause },
      );
    }
  }

  saveCredentials(credentials: S3Credentials): StoredCredentialsSummary {
    if (!this.vault.isAvailable()) {
      throw new CloudSyncError(
        'vault-unavailable',
        'OS credential vault is unavailable; refusing to persist S3 credentials in plaintext.',
      );
    }
    const accessKeyId = credentials.accessKeyId.trim();
    const secretAccessKey = credentials.secretAccessKey.trim();
    const sessionToken = credentials.sessionToken?.trim();
    if (!accessKeyId || !secretAccessKey) {
      throw new CloudSyncError(
        'auth-failed',
        'Both S3 accessKeyId and secretAccessKey are required.',
      );
    }
    const record: EncryptedVaultRecord = {
      schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
      encryptedAccessKeyId: this.vault.encryptSecret(accessKeyId),
      encryptedSecretAccessKey: this.vault.encryptSecret(secretAccessKey),
      ...(sessionToken ? { encryptedSessionToken: this.vault.encryptSecret(sessionToken) } : {}),
      accessKeyIdHint: maskAccessKeyId(accessKeyId),
      updatedAt: new Date().toISOString(),
    };
    this.vault.writeFileSync(this.getVaultPath(), `${JSON.stringify(record, null, 2)}\n`);
    return { hasStoredSecret: true, accessKeyIdHint: record.accessKeyIdHint };
  }

  applyAuthInput(authInput?: CloudSyncAuthInput): StoredCredentialsSummary {
    if (!authInput) return this.getCredentialsSummary();
    if (authInput.clearStored) {
      this.clearCredentials();
      return { hasStoredSecret: false };
    }
    if (
      !authInput.accessKeyId?.trim() &&
      !authInput.secretAccessKey?.trim() &&
      authInput.sessionToken === undefined
    ) {
      return this.getCredentialsSummary();
    }
    const existing = this.readVaultRecord() ? this.readCredentials() : null;
    return this.saveCredentials({
      accessKeyId: authInput.accessKeyId?.trim() || existing?.accessKeyId || '',
      secretAccessKey: authInput.secretAccessKey?.trim() || existing?.secretAccessKey || '',
      sessionToken:
        authInput.sessionToken !== undefined
          ? authInput.sessionToken.trim() || undefined
          : existing?.sessionToken,
    });
  }

  clearCredentials(): void {
    const vaultPath = this.getVaultPath();
    if (existsSync(vaultPath)) unlinkSync(vaultPath);
  }

  saveSettingsCommand(
    cmd: Extract<CloudSyncSettingsCommand, { action: 'save-config' }>,
  ): CloudSyncSettingsDto {
    const prev = this.readConfig();
    const knownSecrets = [
      cmd.authInput?.accessKeyId,
      cmd.authInput?.secretAccessKey,
      cmd.authInput?.sessionToken,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const credSummary = this.applyAuthInput(cmd.authInput);
    const next: StoredCloudSyncConfig = {
      ...prev,
      enabled: cmd.enabled,
      autoSync: cmd.autoSync,
      dailyAutoSnapshot: cmd.dailyAutoSnapshot,
      snapshotRetentionCount: cmd.snapshotRetentionCount,
      deviceName: cmd.deviceName?.trim() || prev.deviceName,
      s3: normalizeS3Config(cmd.s3),
      globalScopes: { ...cmd.globalScopes },
    };
    this.writeConfig(next);
    return toPublicSettingsDto(next, credSummary, knownSecrets);
  }

  disconnectCommand(
    cmd: Extract<CloudSyncSettingsCommand, { action: 'disconnect-backend' }>,
  ): CloudSyncSettingsDto {
    const prev = this.readConfig();
    if (cmd.clearStoredAuth) this.clearCredentials();
    this.writeConfig({
      ...prev,
      enabled: false,
      lastErrorCode: undefined,
      lastErrorMessage: undefined,
    });
    return this.getPublicSettingsDto();
  }

  resolveForTestConnection(
    override?: Extract<CloudSyncSettingsCommand, { action: 'test-connection' }>['overrideConfig'],
  ): { s3: StoredCloudSyncS3Config; creds: S3Credentials | null } {
    const prev = this.readConfig();
    const s3 = override?.s3 ? normalizeS3Config(override.s3) : prev.s3;
    const stored = this.getCredentialsSummary().hasStoredSecret ? this.readCredentials() : null;
    const auth = override?.authInput;
    const creds: S3Credentials | null = auth
      ? {
          accessKeyId: auth.accessKeyId?.trim() || stored?.accessKeyId || '',
          secretAccessKey: auth.secretAccessKey?.trim() || stored?.secretAccessKey || '',
          sessionToken:
            auth.sessionToken !== undefined
              ? auth.sessionToken.trim() || undefined
              : stored?.sessionToken,
        }
      : stored;
    return { s3, creds };
  }

  async testConnection(
    cmd: Extract<CloudSyncSettingsCommand, { action: 'test-connection' }>,
    makeBackend: (
      cfg: StoredCloudSyncS3Config,
      creds: S3Credentials,
    ) => {
      testConnection(signal?: AbortSignal): Promise<{
        ok: boolean;
        latencyMs: number;
        endpointClass: ReturnType<typeof classifyEndpoint>;
        errorCode?: CloudSyncErrorCode;
        detail?: string;
      }>;
    },
    signal?: AbortSignal,
  ) {
    const { s3, creds } = this.resolveForTestConnection(cmd.overrideConfig);
    if (!s3.endpoint || !s3.bucket || !creds?.accessKeyId || !creds?.secretAccessKey) {
      return {
        ok: false,
        latencyMs: 0,
        endpointClass: classifyEndpoint(s3.endpoint),
        errorCode: 'not-configured' as const,
        detail: 'Missing config.',
      };
    }
    return makeBackend(s3, creds).testConnection(signal);
  }

  getPublicSettingsDto(knownSecrets?: readonly string[]): CloudSyncSettingsDto {
    return toPublicSettingsDto(this.readConfig(), this.getCredentialsSummary(), knownSecrets);
  }
}
