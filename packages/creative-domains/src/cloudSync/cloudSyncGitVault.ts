import {
  ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN,
  type CloudSyncGitAuthInput,
  type CloudSyncGitAuthMode,
  type CloudSyncGitConfigInput,
  type CloudSyncGitPublicConfig,
} from '@closure/shared-contracts';
import {
  type DtoLeakCheckOptions,
  type StrictSecretVault,
  StrictSecretVaultError,
  assertNoSecretLeakInDto,
} from '@closure/shell-core/security/strictSecretVault';
import { classifyEndpoint } from './cloudSyncNetworkGuard';
import {
  CLOUD_SYNC_SCHEMA_VERSION,
  CloudSyncError,
  type GitBackendConfig,
  type GitCredentials,
} from './types';

export const CLOUD_SYNC_GIT_VAULT_FILENAME = 'git-credentials.vault.json';
export const CLOUD_SYNC_GIT_FORBIDDEN_DTO_KEYS: ReadonlySet<string> = new Set([
  'gitToken',
  'gitPassword',
  'encryptedGitToken',
  'encryptedGitPassword',
  'personalAccessToken',
  'pat',
  'oauthToken',
  'oauthAccessToken',
  'deviceCode',
  'device_code',
  'clientSecret',
  'client_secret',
  'basicAuth',
  'authorization',
]);

const GIT_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{8,}/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/,
  /\bglpat-[A-Za-z0-9_-]{8,}/,
];

interface EncryptedGitVaultRecord {
  readonly schemaVersion: 1;
  readonly authMode: CloudSyncGitAuthMode;
  readonly encryptedToken: string;
  readonly encryptedUsername?: string;
  readonly tokenHint?: string;
  readonly updatedAt: string;
}

export interface StoredGitCredentialsSummary {
  readonly hasStoredToken: boolean;
  readonly tokenHint?: string;
  readonly authMode?: CloudSyncGitAuthMode;
}

export function assertNoGitSecretLeakInDto(dto: unknown, options: DtoLeakCheckOptions = {}): void {
  const forbiddenKeys = new Set<string>(CLOUD_SYNC_GIT_FORBIDDEN_DTO_KEYS);
  if (options.forbiddenKeys) for (const k of options.forbiddenKeys) forbiddenKeys.add(k);
  assertNoSecretLeakInDto(dto, { forbiddenKeys, knownSecrets: options.knownSecrets });
  const serialized = JSON.stringify(dto);
  if (!serialized) return;
  if (GIT_SECRET_VALUE_PATTERNS.some((re) => re.test(serialized))) {
    throw new StrictSecretVaultError(
      'VAULT_SECRET_LEAK_DETECTED',
      'DTO secret redaction invariant violated: Git credential token pattern detected.',
    );
  }
}

export const createDefaultGitConfig = (): GitBackendConfig => ({
  authMode: 'github-oauth',
  repoUrl: '',
  username: '',
  allowInsecureHttp: false,
  allowPublicRepo: false,
});

export const normalizeGitAuthMode = (raw: unknown): CloudSyncGitAuthMode =>
  raw === 'github-oauth' || raw === 'github-pat' || raw === 'generic-https' ? raw : 'github-oauth';

export function normalizeGitConfig(
  input?: Partial<CloudSyncGitConfigInput> | Partial<GitBackendConfig>,
): GitBackendConfig {
  const oauthClientId = input?.oauthClientId?.trim() || undefined;
  const accountLogin = input?.accountLogin?.trim() || undefined;
  return {
    authMode: normalizeGitAuthMode(input?.authMode),
    repoUrl: typeof input?.repoUrl === 'string' ? input.repoUrl.trim() : '',
    username: typeof input?.username === 'string' ? input.username.trim() : '',
    ...(oauthClientId ? { oauthClientId } : {}),
    ...(accountLogin ? { accountLogin } : {}),
    allowInsecureHttp: Boolean(input?.allowInsecureHttp),
    allowPublicRepo: Boolean(input?.allowPublicRepo),
  };
}

export function resolveAllowPublicRepoFlag(params: {
  prevAllowPublicRepo: boolean;
  requestedAllowPublicRepo?: boolean;
  confirmToken?: string;
}): boolean {
  const { prevAllowPublicRepo, requestedAllowPublicRepo, confirmToken } = params;
  if (requestedAllowPublicRepo === undefined) return prevAllowPublicRepo;
  if (!requestedAllowPublicRepo) return false;
  if (confirmToken === ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN || prevAllowPublicRepo) return true;
  throw new CloudSyncError(
    'repo-not-private',
    'Allowing a public Git repository requires explicit confirmation token.',
  );
}

export function mergeNextGitConfig(
  prevGit: GitBackendConfig | undefined,
  input?: CloudSyncGitConfigInput,
  allowPublicRepo?: boolean,
  publicRepoConfirmToken?: string,
): GitBackendConfig | undefined {
  const base = prevGit ?? createDefaultGitConfig();
  if (!input && allowPublicRepo === undefined) return prevGit;
  const merged = input ? normalizeGitConfig(input) : base;
  const repoChanged = Boolean(input && input.repoUrl.trim() !== base.repoUrl.trim());
  const nextAllow = resolveAllowPublicRepoFlag({
    prevAllowPublicRepo: repoChanged ? false : base.allowPublicRepo,
    requestedAllowPublicRepo: allowPublicRepo ?? input?.allowPublicRepo,
    confirmToken: publicRepoConfirmToken ?? input?.publicRepoConfirmToken,
  });
  return { ...merged, allowPublicRepo: nextAllow };
}

export function maskGitToken(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= 6 ? '***' : `${trimmed.slice(0, 4)}…${trimmed.slice(-2)}`;
}

export function toPublicGitConfigDto(
  git: GitBackendConfig,
  summary: StoredGitCredentialsSummary,
): CloudSyncGitPublicConfig {
  return {
    authMode: git.authMode,
    repoUrl: git.repoUrl,
    username: git.username,
    ...(git.oauthClientId ? { oauthClientId: git.oauthClientId } : {}),
    ...(git.accountLogin ? { accountLogin: git.accountLogin } : {}),
    allowInsecureHttp: git.allowInsecureHttp,
    allowPublicRepo: git.allowPublicRepo,
    hasStoredToken: summary.hasStoredToken,
    ...(summary.tokenHint ? { tokenHint: summary.tokenHint } : {}),
    endpointClass: classifyEndpoint(git.repoUrl),
  };
}

function readGitVaultRecord(
  vault: StrictSecretVault,
  vaultPath: string,
): EncryptedGitVaultRecord | null {
  try {
    const raw = vault.readFileSync(vaultPath);
    if (raw === null) return null;
    const p = JSON.parse(raw) as Partial<EncryptedGitVaultRecord> | null;
    if (!p || p.schemaVersion !== CLOUD_SYNC_SCHEMA_VERSION || typeof p.encryptedToken !== 'string')
      return null;
    return {
      schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
      authMode: normalizeGitAuthMode(p.authMode),
      encryptedToken: p.encryptedToken,
      ...(typeof p.encryptedUsername === 'string'
        ? { encryptedUsername: p.encryptedUsername }
        : {}),
      ...(typeof p.tokenHint === 'string' ? { tokenHint: p.tokenHint } : {}),
      updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : '',
    };
  } catch {
    return null;
  }
}

export function getGitCredentialsSummary(
  vault: StrictSecretVault,
  vaultPath: string,
): StoredGitCredentialsSummary {
  const rec = readGitVaultRecord(vault, vaultPath);
  if (!rec) return { hasStoredToken: false };
  return {
    hasStoredToken: Boolean(rec.encryptedToken),
    authMode: rec.authMode,
    ...(rec.tokenHint ? { tokenHint: rec.tokenHint } : {}),
  };
}

export function readGitCredentials(
  vault: StrictSecretVault,
  vaultPath: string,
): GitCredentials | null {
  const rec = readGitVaultRecord(vault, vaultPath);
  if (!rec) return null;
  if (!vault.isAvailable()) {
    throw new CloudSyncError('vault-unavailable', 'OS credential vault is unavailable.');
  }
  try {
    const username = rec.encryptedUsername ? vault.decryptSecret(rec.encryptedUsername) : undefined;
    const token = vault.decryptSecret(rec.encryptedToken);
    return {
      authMode: rec.authMode,
      ...(username ? { username } : {}),
      ...(token ? { token } : {}),
    };
  } catch (cause) {
    throw new CloudSyncError('vault-unavailable', 'Failed to decrypt stored Git credentials.', {
      cause,
    });
  }
}

export function saveGitCredentials(
  vault: StrictSecretVault,
  vaultPath: string,
  credentials: GitCredentials,
): StoredGitCredentialsSummary {
  if (!vault.isAvailable()) {
    throw new CloudSyncError(
      'vault-unavailable',
      'OS credential vault is unavailable; refusing to persist Git credentials in plaintext.',
    );
  }
  const token = credentials.token?.trim() ?? '';
  const username = credentials.username?.trim();
  if (!token) throw new CloudSyncError('auth-failed', 'Git token or password is required.');
  const record: EncryptedGitVaultRecord = {
    schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
    authMode: credentials.authMode,
    encryptedToken: vault.encryptSecret(token),
    ...(username ? { encryptedUsername: vault.encryptSecret(username) } : {}),
    tokenHint: maskGitToken(token),
    updatedAt: new Date().toISOString(),
  };
  vault.writeFileSync(vaultPath, `${JSON.stringify(record, null, 2)}\n`);
  return { hasStoredToken: true, authMode: record.authMode, tokenHint: record.tokenHint };
}

export function applyGitAuthInput(params: {
  vault: StrictSecretVault;
  vaultPath: string;
  authMode: CloudSyncGitAuthMode;
  authInput?: CloudSyncGitAuthInput;
  removeVaultFile: () => void;
}): StoredGitCredentialsSummary {
  const { vault, vaultPath, authMode, authInput, removeVaultFile } = params;
  if (!authInput) return getGitCredentialsSummary(vault, vaultPath);
  if (authInput.clearStored) {
    removeVaultFile();
    return { hasStoredToken: false };
  }
  if (!authInput.token?.trim() && authInput.username === undefined) {
    return getGitCredentialsSummary(vault, vaultPath);
  }
  const existing = readGitVaultRecord(vault, vaultPath)
    ? readGitCredentials(vault, vaultPath)
    : null;
  const token = authInput.token?.trim() || existing?.token || '';
  if (!token) return getGitCredentialsSummary(vault, vaultPath);
  return saveGitCredentials(vault, vaultPath, {
    authMode,
    token,
    username:
      authInput.username !== undefined
        ? authInput.username.trim() || undefined
        : existing?.username,
  });
}
