import type {
  CloudSyncBackendKind,
  CloudSyncEndpointClass,
  CloudSyncErrorCode,
  CloudSyncGitAuthInput,
  CloudSyncGitAuthMode,
  CloudSyncGitConfigInput,
  CloudSyncSettingsDto,
  CloudSyncTestConnectionResult,
} from '@closure/shared-contracts';

export const CLOUD_SYNC_PUBLIC_CLOUD_CONFIRM_TOKEN = 'ALLOW_LOCAL_ONLY_PUBLIC_CLOUD' as const;
export const CLOUD_SYNC_ALLOW_PUBLIC_GIT_REPO_TOKEN = 'ALLOW_PUBLIC_GIT_REPO' as const;
export type CloudSyncFailure = { errorCode: CloudSyncErrorCode; errorMessage: string };
export const CLOUD_SYNC_EMPTY_AUTH = {
  accessKeyId: '',
  secretAccessKey: '',
  sessionToken: '',
  clearStored: false,
};
export const CLOUD_SYNC_EMPTY_GIT_AUTH = { username: '', token: '', clearStored: false };
export type CloudSyncS3AuthDraft = typeof CLOUD_SYNC_EMPTY_AUTH;
export type CloudSyncGitAuthDraft = typeof CLOUD_SYNC_EMPTY_GIT_AUTH;

export type CloudSyncSettingsDraft = ReturnType<typeof toCloudSyncDraft>;

export const toCloudSyncDraft = (s: CloudSyncSettingsDto) => ({
  enabled: s.enabled,
  backend: s.backend as CloudSyncBackendKind,
  autoSync: s.autoSync,
  dailyAutoSnapshot: s.dailyAutoSnapshot,
  snapshotRetentionCount: String(s.snapshotRetentionCount),
  deviceName: s.deviceName,
  endpoint: s.s3.endpoint,
  region: s.s3.region || 'auto',
  bucket: s.s3.bucket,
  prefix: s.s3.prefix,
  forcePathStyle: s.s3.forcePathStyle,
  allowInsecureHttp: s.s3.allowInsecureHttp,
  gitAuthMode: (s.git?.authMode ?? 'github-oauth') as CloudSyncGitAuthMode,
  gitRepoUrl: s.git?.repoUrl ?? '',
  gitUsername: s.git?.username ?? '',
  gitOauthClientId: s.git?.oauthClientId ?? '',
  gitAccountLogin: s.git?.accountLogin ?? '',
  gitAllowInsecureHttp: s.git?.allowInsecureHttp ?? false,
  gitAllowPublicRepo: s.git?.allowPublicRepo ?? false,
  globalScopes: s.globalScopes,
});

export const buildCloudSyncS3Input = (d: CloudSyncSettingsDraft) => ({
  endpoint: d.endpoint.trim(),
  region: d.region.trim() || 'auto',
  bucket: d.bucket.trim(),
  prefix: d.prefix.trim(),
  forcePathStyle: d.forcePathStyle,
  allowInsecureHttp: d.allowInsecureHttp,
});

export function buildCloudSyncAuthInput(a: CloudSyncS3AuthDraft) {
  if (a.clearStored) return { clearStored: true };
  const [ak, sk, st] = [a.accessKeyId.trim(), a.secretAccessKey.trim(), a.sessionToken.trim()];
  if (!ak && !sk && !st) return undefined;
  return {
    ...(ak && { accessKeyId: ak }),
    ...(sk && { secretAccessKey: sk }),
    ...(st && { sessionToken: st }),
  };
}

export function buildCloudSyncGitInput(
  d: CloudSyncSettingsDraft,
  tok?: typeof CLOUD_SYNC_ALLOW_PUBLIC_GIT_REPO_TOKEN,
): CloudSyncGitConfigInput {
  const [u, cid, login] = [
    d.gitUsername.trim(),
    d.gitOauthClientId.trim(),
    d.gitAccountLogin.trim(),
  ];
  return {
    authMode: d.gitAuthMode,
    repoUrl: d.gitRepoUrl.trim(),
    ...(u && { username: u }),
    ...(cid && { oauthClientId: cid }),
    ...(login && { accountLogin: login }),
    allowInsecureHttp: d.gitAllowInsecureHttp,
    allowPublicRepo: d.gitAllowPublicRepo,
    ...(d.gitAllowPublicRepo && tok && { publicRepoConfirmToken: tok }),
  };
}

export function buildCloudSyncGitAuthInput(
  a: CloudSyncGitAuthDraft,
  uOverride?: string,
): CloudSyncGitAuthInput | undefined {
  if (a.clearStored) return { clearStored: true };
  const [token, username] = [a.token.trim(), (uOverride ?? a.username).trim()];
  return token || username ? { ...(username && { username }), ...(token && { token }) } : undefined;
}

export function buildCloudSyncGitOverride(
  d: CloudSyncSettingsDraft,
  a: CloudSyncGitAuthDraft,
  tok?: typeof CLOUD_SYNC_ALLOW_PUBLIC_GIT_REPO_TOKEN,
) {
  const gitAuthInput = buildCloudSyncGitAuthInput(a, d.gitUsername);
  return {
    git: buildCloudSyncGitInput(d, tok),
    ...(gitAuthInput && { gitAuthInput }),
    allowPublicRepo: d.gitAllowPublicRepo,
    ...(d.gitAllowPublicRepo && tok && { publicRepoConfirmToken: tok }),
  };
}

export function buildCloudSyncTestOverride(
  d: CloudSyncSettingsDraft,
  s3Auth: CloudSyncS3AuthDraft,
  gitAuth: CloudSyncGitAuthDraft,
  tok?: typeof CLOUD_SYNC_ALLOW_PUBLIC_GIT_REPO_TOKEN,
) {
  if (d.backend === 'git') {
    return { backend: 'git' as const, ...buildCloudSyncGitOverride(d, gitAuth, tok) };
  }
  const s3 = buildCloudSyncS3Input(d);
  return s3.endpoint && s3.bucket
    ? { backend: 's3' as const, s3, authInput: buildCloudSyncAuthInput(s3Auth) }
    : undefined;
}

export function buildSaveConfigCommand(
  d: CloudSyncSettingsDraft,
  s3Auth: CloudSyncS3AuthDraft,
  gitAuth: CloudSyncGitAuthDraft,
  tok?: typeof CLOUD_SYNC_ALLOW_PUBLIC_GIT_REPO_TOKEN,
) {
  const n = Number.parseInt(d.snapshotRetentionCount, 10);
  const ai = buildCloudSyncAuthInput(s3Auth);
  const dev = d.deviceName.trim();
  return {
    action: 'save-config' as const,
    enabled: d.enabled,
    backend: d.backend,
    autoSync: d.autoSync,
    dailyAutoSnapshot: d.dailyAutoSnapshot,
    snapshotRetentionCount: Number.isFinite(n) ? Math.min(365, Math.max(1, n)) : 30,
    ...(dev && { deviceName: dev }),
    s3: buildCloudSyncS3Input(d),
    ...(ai && { authInput: ai }),
    ...(d.backend === 'git' && buildCloudSyncGitOverride(d, gitAuth, tok)),
    globalScopes: d.globalScopes,
  };
}

export const CLOUD_SYNC_SCOPE_KEYS: Array<keyof CloudSyncSettingsDto['globalScopes']> = [
  'preferences',
  'presetHub',
  'taskModels',
  'authorHindsight',
  'tavernCompat',
];
export const CLOUD_SYNC_S3_FIELDS = [
  ['endpoint', 'cloudSync.s3.endpoint', 'cloud-sync-endpoint-input', true],
  ['region', 'cloudSync.s3.region', 'cloud-sync-region-input', false],
  ['bucket', 'cloudSync.s3.bucket', 'cloud-sync-bucket-input', false],
  ['prefix', 'cloudSync.s3.prefix', 'cloud-sync-prefix-input', false],
  ['deviceName', 'cloudSync.settings.deviceName', 'cloud-sync-device-name-input', false],
] as const;
export const CLOUD_SYNC_AUTH_FIELDS = [
  ['accessKeyId', 'cloudSync.s3.accessKeyId', 'text', 'cloud-sync-access-key-input', false],
  [
    'secretAccessKey',
    'cloudSync.s3.secretAccessKey',
    'password',
    'cloud-sync-secret-key-input',
    false,
  ],
  ['sessionToken', 'cloudSync.s3.sessionToken', 'password', undefined, true],
] as const;
export const CLOUD_SYNC_POLICY_SWITCHES = [
  ['autoSync', 'refresh', 'cloudSync.policy.autoSync', 'cloudSync.policy.autoSyncDesc'],
  [
    'dailyAutoSnapshot',
    'archive',
    'cloudSync.policy.dailySnapshot',
    'cloudSync.policy.dailySnapshotDesc',
  ],
] as const;
export const CLOUD_SYNC_GIT_MODES = [
  ['github-oauth', 'cloudSync.git.modeGithubOauth', 'cloud-sync-git-mode-oauth'],
  ['github-pat', 'cloudSync.git.modeGithubPat', 'cloud-sync-git-mode-pat'],
  ['generic-https', 'cloudSync.git.modeGenericHttps', 'cloud-sync-git-mode-https'],
] as const;
export const cloudSyncErrorKey = (code: CloudSyncErrorCode | undefined) =>
  code ? `cloudSync.errors.${code}` : 'cloudSync.errors.unknown';
export function toFailedTestResult(
  errorCode: CloudSyncErrorCode,
  detail: string,
  endpointClass: CloudSyncEndpointClass = 'public-cloud',
): CloudSyncTestConnectionResult {
  return { ok: false, latencyMs: 0, endpointClass, errorCode, detail };
}
export function isLikelyPublicCloudUrl(raw: string): boolean {
  try {
    const h = new URL(raw.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h === '::1' || /\.(local|lan|internal)$/.test(h)) return false;
    return !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  } catch {
    return false;
  }
}
