import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CloudSyncAuthInput,
  CloudSyncBackendKind,
  CloudSyncErrorCode,
  CloudSyncGitAuthInput,
  CloudSyncGitAuthMode,
  CloudSyncGlobalScopes,
  CloudSyncS3ConfigInput,
  CloudSyncSettingsCommand,
  CloudSyncSettingsDto,
  CloudSyncTestConnectionResult,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import yaml from 'yaml';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  type StrictSecretVault,
  strictSecretVault,
} from '@closure/shell-core/security/strictSecretVault';
import * as gitVault from './cloudSyncGitVault';
import { classifyEndpoint } from './cloudSyncNetworkGuard';
import {
  CLOUD_SYNC_SCHEMA_VERSION,
  CloudSyncError,
  type GitBackendConfig,
  type GitCredentials,
  type S3Credentials,
} from './types';

export {
  CLOUD_SYNC_GIT_FORBIDDEN_DTO_KEYS,
  CLOUD_SYNC_GIT_VAULT_FILENAME,
} from './cloudSyncGitVault';
export const maskAccessKeyId = gitVault.maskGitToken;
export const CLOUD_SYNC_DIR_NAME = 'cloud-sync';
export const CLOUD_SYNC_CONFIG_FILENAME = 'config.yaml';
export const CLOUD_SYNC_VAULT_FILENAME = 'credentials.vault.json';
export const DEFAULT_SNAPSHOT_RETENTION_COUNT = 30;
const BASE_FORBIDDEN_KEYS =
  'password,proxyPassword,encryptedPassword,rawToken,rawKey,apiKey,encryptedApiKey,refreshToken,accessToken,secretAccessKey,encryptedSecretAccessKey,sessionToken,accessKeyId,credentials';
export const CLOUD_SYNC_FORBIDDEN_DTO_KEYS: ReadonlySet<string> = new Set([
  ...BASE_FORBIDDEN_KEYS.split(','),
  ...gitVault.CLOUD_SYNC_GIT_FORBIDDEN_DTO_KEYS,
]);

export type StoredCloudSyncS3Config = Readonly<
  Omit<CloudSyncS3ConfigInput, 'prefix'> & { prefix: string }
>;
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
  readonly git?: GitBackendConfig;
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
type TestConnOverride = Extract<
  CloudSyncSettingsCommand,
  { action: 'test-connection' }
>['overrideConfig'];
type MakeS3Backend = (
  cfg: StoredCloudSyncS3Config,
  creds: S3Credentials,
) => { testConnection(signal?: AbortSignal): Promise<CloudSyncTestConnectionResult> };
const str = (v: unknown, fb = ''): string => (typeof v === 'string' ? v.trim() : fb);
const bool = (v: unknown, fb: boolean): boolean => (typeof v === 'boolean' ? v : fb);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const unlinkIfExists = (p: string): void => {
  if (existsSync(p)) unlinkSync(p);
};
const pickNonEmpty = (v: unknown, fb: string, max?: number): string => {
  const s = str(v);
  return s ? (max ? s.slice(0, max) : s) : fb;
};

export const createDefaultGlobalScopes = (): CloudSyncGlobalScopes => ({
  preferences: true,
  presetHub: true,
  taskModels: true,
  authorHindsight: false,
  tavernCompat: false,
});

export function createDefaultCloudSyncConfig(hostname?: () => string): StoredCloudSyncConfig {
  const host = (hostname?.() ?? os.hostname() ?? 'Closure').trim() || 'Closure';
  return {
    schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
    enabled: false,
    backend: 's3',
    deviceId: randomUUID(),
    deviceName: host.slice(0, 128),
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

const normalizeS3 = (i?: Partial<CloudSyncS3ConfigInput>): StoredCloudSyncS3Config => ({
  endpoint: str(i?.endpoint),
  region: pickNonEmpty(i?.region, 'auto'),
  bucket: str(i?.bucket),
  prefix: str(i?.prefix),
  forcePathStyle: bool(i?.forcePathStyle, true),
  allowInsecureHttp: bool(i?.allowInsecureHttp, false),
});

const normalizeScopes = (i?: Partial<CloudSyncGlobalScopes>): CloudSyncGlobalScopes => {
  const d = createDefaultGlobalScopes();
  return {
    preferences: bool(i?.preferences, d.preferences),
    presetHub: bool(i?.presetHub, d.presetHub),
    taskModels: bool(i?.taskModels, d.taskModels),
    authorHindsight: bool(i?.authorHindsight, d.authorHindsight),
    tavernCompat: bool(i?.tavernCompat, d.tavernCompat),
  };
};

export function toPublicSettingsDto(
  config: StoredCloudSyncConfig,
  credSummary: StoredCredentialsSummary,
  knownSecrets?: readonly string[],
  gitCredSummary?: gitVault.StoredGitCredentialsSummary,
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
    ...(config.git || gitCredSummary
      ? {
          git: gitVault.toPublicGitConfigDto(
            config.git ?? gitVault.createDefaultGitConfig(),
            gitCredSummary ?? { hasStoredToken: false },
          ),
        }
      : {}),
    globalScopes: { ...config.globalScopes },
    ...(config.lastGlobalSyncAt ? { lastGlobalSyncAt: config.lastGlobalSyncAt } : {}),
    ...(config.lastErrorCode ? { lastErrorCode: config.lastErrorCode } : {}),
    ...(config.lastErrorMessage ? { lastErrorMessage: config.lastErrorMessage } : {}),
  };
  gitVault.assertNoGitSecretLeakInDto(dto, {
    forbiddenKeys: CLOUD_SYNC_FORBIDDEN_DTO_KEYS,
    knownSecrets,
  });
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

  getSyncDir = () =>
    path.join(
      path.resolve(this.configDirOverride ?? resolveClosureConfigDir()),
      CLOUD_SYNC_DIR_NAME,
    );
  getConfigPath = () => path.join(this.getSyncDir(), CLOUD_SYNC_CONFIG_FILENAME);
  getVaultPath = () => path.join(this.getSyncDir(), CLOUD_SYNC_VAULT_FILENAME);
  getGitVaultPath = () => path.join(this.getSyncDir(), gitVault.CLOUD_SYNC_GIT_VAULT_FILENAME);
  isVaultAvailable = () => this.vault.isAvailable();

  readConfig(): StoredCloudSyncConfig {
    const configPath = this.getConfigPath();
    if (!existsSync(configPath)) return createDefaultCloudSyncConfig(this.hostnameFn);
    try {
      const p = yaml.parse(
        decodeFileToUtf8(readFileSync(configPath)),
      ) as Partial<StoredCloudSyncConfig> | null;
      if (!p || typeof p !== 'object') return createDefaultCloudSyncConfig(this.hostnameFn);
      const d = createDefaultCloudSyncConfig(this.hostnameFn);
      const r = p.snapshotRetentionCount;
      return {
        schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
        enabled: bool(p.enabled, d.enabled),
        backend: p.backend === 'git' ? 'git' : 's3',
        deviceId: pickNonEmpty(p.deviceId, d.deviceId),
        deviceName: pickNonEmpty(p.deviceName, d.deviceName, 128),
        autoSync: bool(p.autoSync, d.autoSync),
        dailyAutoSnapshot: bool(p.dailyAutoSnapshot, d.dailyAutoSnapshot),
        snapshotRetentionCount:
          typeof r === 'number' && Number.isInteger(r) && r >= 1 && r <= 365
            ? r
            : d.snapshotRetentionCount,
        s3: normalizeS3(p.s3),
        ...(p.git && typeof p.git === 'object' ? { git: gitVault.normalizeGitConfig(p.git) } : {}),
        globalScopes: normalizeScopes(p.globalScopes),
        ...(optStr(p.lastGlobalSyncAt) ? { lastGlobalSyncAt: p.lastGlobalSyncAt } : {}),
        ...(optStr(p.lastErrorCode)
          ? { lastErrorCode: p.lastErrorCode as CloudSyncErrorCode }
          : {}),
        ...(optStr(p.lastErrorMessage) ? { lastErrorMessage: p.lastErrorMessage } : {}),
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
    try {
      const raw = this.vault.readFileSync(this.getVaultPath());
      const p = raw === null ? null : (JSON.parse(raw) as Partial<EncryptedVaultRecord> | null);
      return p?.schemaVersion === CLOUD_SYNC_SCHEMA_VERSION &&
        typeof p.encryptedAccessKeyId === 'string' &&
        typeof p.encryptedSecretAccessKey === 'string'
        ? (p as EncryptedVaultRecord)
        : null;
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
    if (!this.vault.isAvailable())
      throw new CloudSyncError('vault-unavailable', 'OS credential vault is unavailable.');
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
        'OS credential vault is unavailable; refusing plaintext S3 credentials.',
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
      accessKeyIdHint: gitVault.maskGitToken(accessKeyId),
      updatedAt: new Date().toISOString(),
    };
    this.vault.writeFileSync(this.getVaultPath(), `${JSON.stringify(record, null, 2)}\n`);
    return { hasStoredSecret: true, accessKeyIdHint: record.accessKeyIdHint };
  }

  private mergeS3Creds(a?: CloudSyncAuthInput, cur?: S3Credentials | null): S3Credentials {
    return {
      accessKeyId: a?.accessKeyId?.trim() || cur?.accessKeyId || '',
      secretAccessKey: a?.secretAccessKey?.trim() || cur?.secretAccessKey || '',
      sessionToken:
        a?.sessionToken !== undefined ? a.sessionToken.trim() || undefined : cur?.sessionToken,
    };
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
    const cur = this.readVaultRecord() ? this.readCredentials() : null;
    return this.saveCredentials(this.mergeS3Creds(authInput, cur));
  }

  clearCredentials = (): void => unlinkIfExists(this.getVaultPath());
  getGitCredentialsSummary = () =>
    gitVault.getGitCredentialsSummary(this.vault, this.getGitVaultPath());
  readGitCredentials = () => gitVault.readGitCredentials(this.vault, this.getGitVaultPath());
  saveGitCredentials = (creds: GitCredentials) =>
    gitVault.saveGitCredentials(this.vault, this.getGitVaultPath(), creds);
  clearGitCredentials = (): void => unlinkIfExists(this.getGitVaultPath());
  applyGitAuthInput = (authMode: CloudSyncGitAuthMode, authInput?: CloudSyncGitAuthInput) =>
    gitVault.applyGitAuthInput({
      vault: this.vault,
      vaultPath: this.getGitVaultPath(),
      authMode,
      authInput,
      removeVaultFile: this.clearGitCredentials,
    });

  saveSettingsCommand(
    cmd: Extract<CloudSyncSettingsCommand, { action: 'save-config' }>,
  ): CloudSyncSettingsDto {
    const prev = this.readConfig();
    const knownSecrets = [
      cmd.authInput?.accessKeyId,
      cmd.authInput?.secretAccessKey,
      cmd.authInput?.sessionToken,
      cmd.gitAuthInput?.token,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const credSummary = this.applyAuthInput(cmd.authInput);
    const nextGit = gitVault.mergeNextGitConfig(
      prev.git,
      cmd.git,
      cmd.allowPublicRepo,
      cmd.publicRepoConfirmToken,
    );
    const gitSummary = this.applyGitAuthInput(
      (nextGit ?? gitVault.createDefaultGitConfig()).authMode,
      cmd.gitAuthInput,
    );
    const nextBackend = cmd.backend ?? prev.backend;
    const preserveS3 =
      !cmd.s3 || (nextBackend === 'git' && !cmd.s3.endpoint.trim() && !cmd.s3.bucket.trim());
    const next: StoredCloudSyncConfig = {
      ...prev,
      enabled: cmd.enabled,
      backend: nextBackend,
      autoSync: cmd.autoSync,
      dailyAutoSnapshot: cmd.dailyAutoSnapshot,
      snapshotRetentionCount: cmd.snapshotRetentionCount,
      deviceName: cmd.deviceName?.trim() || prev.deviceName,
      s3: preserveS3 ? prev.s3 : normalizeS3(cmd.s3),
      ...(nextGit ? { git: nextGit } : {}),
      globalScopes: { ...cmd.globalScopes },
    };
    this.writeConfig(next);
    return toPublicSettingsDto(
      next,
      credSummary,
      knownSecrets,
      nextGit || gitSummary.hasStoredToken ? gitSummary : undefined,
    );
  }

  disconnectCommand(
    cmd: Extract<CloudSyncSettingsCommand, { action: 'disconnect-backend' }>,
  ): CloudSyncSettingsDto {
    const prev = this.readConfig();
    if (cmd.clearStoredAuth) {
      if ((cmd.backend ?? prev.backend) === 'git') this.clearGitCredentials();
      else this.clearCredentials();
    }
    this.writeConfig({
      ...prev,
      enabled: false,
      lastErrorCode: undefined,
      lastErrorMessage: undefined,
    });
    return this.getPublicSettingsDto();
  }

  resolveForTestConnection(override?: TestConnOverride) {
    const s3 = override?.s3 ? normalizeS3(override.s3) : this.readConfig().s3;
    const stored = this.getCredentialsSummary().hasStoredSecret ? this.readCredentials() : null;
    return {
      s3,
      creds: override?.authInput ? this.mergeS3Creds(override.authInput, stored) : stored,
    };
  }

  resolveGitForTestConnection(override?: TestConnOverride): {
    git: GitBackendConfig;
    creds: GitCredentials | null;
  } {
    const { git, allowPublicRepo, publicRepoConfirmToken, gitAuthInput: a } = override ?? {};
    const cfg =
      gitVault.mergeNextGitConfig(
        this.readConfig().git,
        git,
        allowPublicRepo,
        publicRepoConfirmToken,
      ) ?? gitVault.createDefaultGitConfig();
    const s = this.getGitCredentialsSummary().hasStoredToken ? this.readGitCredentials() : null;
    const creds = a
      ? {
          authMode: cfg.authMode,
          username: a.username !== undefined ? a.username.trim() || undefined : s?.username,
          token: a.token?.trim() || s?.token || undefined,
        }
      : s;
    return { git: cfg, creds };
  }

  async testConnection(
    cmd: Extract<CloudSyncSettingsCommand, { action: 'test-connection' }>,
    makeBackend: MakeS3Backend,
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
    const cfg = this.readConfig();
    const gitSummary = this.getGitCredentialsSummary();
    return toPublicSettingsDto(
      cfg,
      this.getCredentialsSummary(),
      knownSecrets,
      cfg.git || gitSummary.hasStoredToken ? gitSummary : undefined,
    );
  }
}
