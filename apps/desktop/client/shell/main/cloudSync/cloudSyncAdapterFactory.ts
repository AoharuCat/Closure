import type * as C from '@closure/shared-contracts';
import { createDefaultGitConfig } from '@closure/creative-domains/cloudSync/cloudSyncGitVault';
import { type CloudSyncDnsResolver, classifyEndpoint } from '@closure/creative-domains/cloudSync/cloudSyncNetworkGuard';
import {
  type CloudSyncRemoteAdapter,
  type RemoteProjectTarget,
  createS3RemoteAdapter,
} from './cloudSyncRemoteAdapter';
import type { CloudSyncVaultStore, StoredCloudSyncConfig } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import { type GitRemoteAdapterOptions, createGitRemoteAdapter } from './gitBackend';
import {
  GitHubDeviceOAuthManager,
  createPrivateGitHubRepository,
  verifyGitHubRepository,
} from '@closure/creative-domains/cloudSync/gitHubApiClient';
import { createS3Backend } from '@closure/creative-domains/cloudSync/s3Backend';
import * as T from '@closure/creative-domains/cloudSync/types';

type SettingsCmd<A extends C.CloudSyncSettingsCommand['action']> = Extract<
  C.CloudSyncSettingsCommand,
  { action: A }
>;
export type CloudSyncAdapterFactory = ReturnType<typeof createCloudSyncAdapterFactory>;

export interface CloudSyncAdapterFactoryOptions {
  readonly vaultStore: CloudSyncVaultStore;
  readonly createBackend?: (
    cfg: T.S3BackendConfig,
    creds: T.S3Credentials,
  ) => T.CloudStorageBackend;
  readonly createGitAdapter?: (opts: GitRemoteAdapterOptions) => CloudSyncRemoteAdapter;
  readonly gitMirrorsRoot?: string;
  readonly gitHubApiBaseUrl?: string;
  readonly gitHubOAuthBaseUrl?: string;
  readonly gitDefaultOAuthClientId?: string;
  readonly gitChunkThresholdBytes?: number;
  readonly gitChunkSizeBytes?: number;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly dnsLookup?: CloudSyncDnsResolver;
  readonly now?: () => Date;
}

/** Builds unified S3/Git remote adapters and owns GitHub OAuth / repository control-plane actions. */
export function createCloudSyncAdapterFactory(opts: CloudSyncAdapterFactoryOptions) {
  const { vaultStore } = opts;
  const allowHttpForTestBase = Boolean(
    opts.gitHubApiBaseUrl?.startsWith('http://') || opts.gitHubOAuthBaseUrl?.startsWith('http://'),
  );
  const ghTransport = {
    apiBaseUrl: opts.gitHubApiBaseUrl,
    fetchFn: opts.fetchFn,
    dnsLookup: opts.dnsLookup,
  };
  const readStoredGit = () =>
    vaultStore.getGitCredentialsSummary().hasStoredToken ? vaultStore.readGitCredentials() : null;
  const oauth = new GitHubDeviceOAuthManager({
    ...ghTransport,
    oauthBaseUrl: opts.gitHubOAuthBaseUrl,
    defaultClientId: opts.gitDefaultOAuthClientId,
    allowInsecureHttp: allowHttpForTestBase,
    now: opts.now ? () => opts.now!().getTime() : undefined,
  });
  const makeS3 = (config: T.S3BackendConfig, credentials: T.S3Credentials) =>
    opts.createBackend
      ? opts.createBackend(config, credentials)
      : createS3Backend({
          config,
          credentials,
          baseFetch: opts.fetchFn,
          resolveHost: opts.dnsLookup,
          now: opts.now,
        });
  const makeGit = (config: T.GitBackendConfig, credentials: T.GitCredentials | null) => {
    const adapterOpts: GitRemoteAdapterOptions = {
      config,
      credentials,
      mirrorsRoot: opts.gitMirrorsRoot,
      chunkThresholdBytes: opts.gitChunkThresholdBytes,
      chunkSizeBytes: opts.gitChunkSizeBytes,
      ...ghTransport,
    };
    return opts.createGitAdapter
      ? opts.createGitAdapter(adapterOpts)
      : createGitRemoteAdapter(adapterOpts);
  };

  return {
    resolveAdapter(target?: RemoteProjectTarget): {
      adapter: CloudSyncRemoteAdapter;
      config: StoredCloudSyncConfig;
    } {
      const config = vaultStore.readConfig();
      if (config.backend === 'git') {
        const baseGit = config.git ?? createDefaultGitConfig();
        const effectiveUrl = target?.customGitRepoUrl?.trim() || baseGit.repoUrl.trim();
        if (!effectiveUrl)
          throw new T.CloudSyncError('not-configured', 'Git repository URL is required.');
        return { adapter: makeGit({ ...baseGit, repoUrl: effectiveUrl }, readStoredGit()), config };
      }
      if (!config.s3.endpoint || !config.s3.bucket) {
        throw new T.CloudSyncError('not-configured', 'Endpoint/bucket missing.');
      }
      const creds = vaultStore.readCredentials();
      if (!creds) throw new T.CloudSyncError('not-configured', 'Credentials missing.');
      return {
        adapter: createS3RemoteAdapter(makeS3(config.s3, creds), config.s3.endpoint),
        config,
      };
    },

    isBackendConfigured(config: StoredCloudSyncConfig, state?: T.LocalSyncState | null): boolean {
      return config.backend === 'git'
        ? Boolean(state?.customGitRepoUrl?.trim() || config.git?.repoUrl?.trim())
        : Boolean(
            config.s3.endpoint &&
              config.s3.bucket &&
              vaultStore.getCredentialsSummary().hasStoredSecret,
          );
    },

    async testConnection(
      cmd: SettingsCmd<'test-connection'>,
      signal?: AbortSignal,
    ): Promise<C.CloudSyncTestConnectionResult> {
      const backend = cmd.overrideConfig?.backend ?? vaultStore.readConfig().backend;
      if (backend === 'git') {
        const { git, creds } = vaultStore.resolveGitForTestConnection(cmd.overrideConfig);
        if (!git.repoUrl.trim()) {
          return {
            ok: false,
            latencyMs: 0,
            endpointClass: classifyEndpoint(''),
            errorCode: 'not-configured',
            detail: 'Missing Git repository URL.',
          };
        }
        return makeGit(git, creds).testConnection(signal);
      }
      return vaultStore.testConnection(cmd, makeS3, signal);
    },

    startGitOAuth(cmd: SettingsCmd<'git-oauth-start'>, signal?: AbortSignal) {
      const clientId =
        cmd.clientId?.trim() ||
        vaultStore.readConfig().git?.oauthClientId?.trim() ||
        opts.gitDefaultOAuthClientId;
      return oauth.startDeviceFlow({ clientId, signal });
    },

    async pollGitOAuth(
      cmd: SettingsCmd<'git-oauth-poll'>,
      signal?: AbortSignal,
    ): Promise<C.CloudSyncGitOAuthPollResult<C.CloudSyncSettingsDto>> {
      const out = await oauth.pollDeviceFlow(cmd.sessionId, signal);
      if (out.status !== 'authorized') return { status: out.status, intervalSec: out.intervalSec };
      vaultStore.saveGitCredentials({
        authMode: 'github-oauth',
        username: out.accountLogin,
        token: out.accessToken,
      });
      const prev = vaultStore.readConfig();
      vaultStore.writeConfig({
        ...prev,
        git: {
          ...(prev.git ?? createDefaultGitConfig()),
          authMode: 'github-oauth',
          accountLogin: out.accountLogin,
        },
      });
      return {
        status: 'authorized',
        intervalSec: out.intervalSec,
        accountLogin: out.accountLogin,
        settings: vaultStore.getPublicSettingsDto([out.accessToken]),
      };
    },

    cancelGitOAuth: (cmd: SettingsCmd<'git-oauth-cancel'>): C.CloudSyncGitOAuthCancelResult => ({
      cancelled: oauth.cancel(cmd.sessionId),
    }),

    async verifyGitRepo(cmd: SettingsCmd<'git-verify-repo'>, signal?: AbortSignal) {
      const prevGit = vaultStore.readConfig().git ?? createDefaultGitConfig();
      const { git, creds } = vaultStore.resolveGitForTestConnection({
        git: {
          ...prevGit,
          ...(cmd.repoUrl !== undefined ? { repoUrl: cmd.repoUrl } : {}),
          ...(cmd.authMode !== undefined ? { authMode: cmd.authMode } : {}),
        },
        gitAuthInput: cmd.gitAuthInput,
      });
      const repoUrl = cmd.repoUrl?.trim() || git.repoUrl.trim();
      if (!repoUrl) throw new T.CloudSyncError('not-configured', 'Git repository URL is required.');
      return verifyGitHubRepository({
        ...ghTransport,
        repoUrl,
        token: creds?.token,
        allowInsecureHttp: git.allowInsecureHttp || allowHttpForTestBase,
        signal,
      });
    },

    async createPrivateGitRepo(
      cmd: SettingsCmd<'git-create-private-repo'>,
      signal?: AbortSignal,
    ): Promise<C.CloudSyncGitCreatePrivateRepoResult<C.CloudSyncSettingsDto>> {
      const token = cmd.gitAuthInput?.token?.trim() || readStoredGit()?.token?.trim() || '';
      if (!token) throw new T.CloudSyncError('auth-failed', 'GitHub access token is required.');
      const created = await createPrivateGitHubRepository({
        ...ghTransport,
        repoName: cmd.repoName,
        description: cmd.description,
        token,
        allowInsecureHttp: allowHttpForTestBase,
        signal,
      });
      const prev = vaultStore.readConfig();
      vaultStore.writeConfig({
        ...prev,
        git: {
          ...(prev.git ?? createDefaultGitConfig()),
          repoUrl: created.repoUrl,
          allowPublicRepo: false,
        },
      });
      return { ...created, settings: vaultStore.getPublicSettingsDto([token]) };
    },

    dispose: () => oauth.dispose(),
  };
}
