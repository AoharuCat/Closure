import os from 'node:os';
import {
  CLOUD_SYNC_CHANNELS,
  type CloudSyncGitOAuthPollResult,
  type CloudSyncGitOAuthStartResult,
  type CloudSyncSettingsCommandResult,
  type CloudSyncSettingsDto,
} from '@closure/shared-contracts';
import {
  IPC_CHANNEL_POLICY_MAP,
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_TOP_LEVEL_KEYS,
  getIpcChannelPolicy,
} from '@closure/shared-contracts/ipc/channelRegistry';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudSyncError, assertNoGitSecretLeakInDto } from '../../main/cloudSync';
import {
  type CloudSyncEngineIpcAdapter,
  type CloudSyncSchedulerAdapter,
  registerCloudSyncIpc,
  registerCloudSyncMainWiring,
} from '../../main/ipc/cloudSyncIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  DEFAULT_TEST_SCOPES,
  cleanupTempDirs,
  createGitDeviceHarness,
  makeTempDir,
  writeSampleBook,
} from './helpers/gitTestFixtures';
import { type MockGitHttpServer, startMockGitHttpServer } from './helpers/mockGitHttpServer';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  isProjectLeaderRunActive: vi.fn(() => false),
}));
vi.mock('../../main/fs/projectWatcher', () => ({
  registerProjectWatchObserver: vi.fn(() => () => undefined),
}));
vi.mock('../../main/sync', () => ({ subscribeProjectSaved: vi.fn(() => () => undefined) }));
vi.mock('@closure/shell-core/core/toolNotify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/core/toolNotify')>()),
  subscribeToolEventsInternal: vi.fn(() => () => undefined),
}));
vi.mock('../../main/ipc/projectLifecycle', () => ({
  registerProjectLifecycleTeardownHook: vi.fn(() => () => undefined),
}));
vi.mock('../../main/runtime/deepInquiry/inquiryGraphV20', () => ({
  hasActiveInquiryRuns: vi.fn(() => false),
}));
vi.mock('../../main/runtime/deepInquiry/readingEngine', () => ({
  hasActiveDeepReadingSessions: vi.fn(() => false),
}));

const tempDirs: string[] = [];
const allowedDirs: string[] = [];
const servers: MockGitHttpServer[] = [];
const disposers: Array<() => void> = [];

function makeEvent(): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  return {
    sender: { id: 202, isDestroyed: () => false, mainFrame: frame },
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
}

function createMockIpc() {
  const handlers = new Map<string, (ev: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  return {
    handlers,
    ipc: {
      handle: (ch: string, fn: (ev: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handlers.set(ch, fn);
      },
      removeHandler: (ch: string) => {
        handlers.delete(ch);
      },
    },
    invoke: async <T>(ch: string, ev: IpcMainInvokeEvent, ...args: unknown[]): Promise<T> => {
      const fn = handlers.get(ch);
      if (!fn) throw new Error(`missing handler: ${ch}`);
      return (await fn(ev, ...args)) as T;
    },
  };
}

const createMockScheduler = (): CloudSyncSchedulerAdapter => ({
  notifyProjectOpened: vi.fn(),
  notifyProjectChanged: vi.fn(),
  notifyProjectClosed: vi.fn(),
  hasPendingWork: vi.fn(() => false),
  flushWithBudget: vi.fn(async () => undefined),
  dispose: vi.fn(),
});

afterEach(async () => {
  vi.restoreAllMocks();
  registerShowcaseSenderProjectResolver(null);
  while (disposers.length > 0) disposers.pop()!();
  while (allowedDirs.length > 0) revokePath(allowedDirs.pop()!);
  while (servers.length > 0) await servers.pop()!.close();
  await cleanupTempDirs(tempDirs);
});

describe('cloudSyncGitIpc (5 git-* actions, dispose, redaction, and channel invariants)', () => {
  it('keeps exactly 5 CLOUD_SYNC_CHANNELS registered and adds zero new preload top-level keys', () => {
    const channels = Object.values(CLOUD_SYNC_CHANNELS);
    expect(channels).toHaveLength(5);
    for (const ch of channels) {
      expect(IPC_CHANNEL_POLICY_MAP.has(ch)).toBe(true);
      expect(getIpcChannelPolicy(ch)).toBeDefined();
    }
    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBeLessThanOrEqual(PRELOAD_MAX_TOP_LEVEL_KEYS);
  });

  it('dispatches save-config(git), all 5 git-* settings actions, set-policy(customGit*), and cleans OAuth on dispose()', async () => {
    const server = await startMockGitHttpServer({
      oauthUserLogin: 'ipc-writer',
      oauthIntervalSec: 1,
    });
    servers.push(server);
    await server.ensureRepo('ipc-writer/existing-vault');

    const dev = createGitDeviceHarness(tempDirs, {
      gitHubApiBaseUrl: server.url,
      gitHubOAuthBaseUrl: server.url,
      gitDefaultOAuthClientId: 'Iv1.ipcclient',
    });
    const bookDir = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '80001',
      title: 'IPC Book',
    });
    allowPath(bookDir);
    allowedDirs.push(bookDir);
    registerShowcaseSenderProjectResolver(() => bookDir);

    const mockIpc = createMockIpc();
    const wiring = registerCloudSyncMainWiring({
      engine: dev.engine,
      scheduler: createMockScheduler(),
      registrarDefaults: { ipc: mockIpc.ipc },
      getWindows: () => [],
    });
    disposers.push(() => wiring.dispose());
    const ev = makeEvent();
    const { settingsCommand, projectCommand } = CLOUD_SYNC_CHANNELS;

    // save-config with backend: 'git'
    const saveRes = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'save-config',
      enabled: true,
      backend: 'git',
      deviceName: 'IPC-PC',
      autoSync: true,
      dailyAutoSnapshot: false,
      snapshotRetentionCount: 15,
      globalScopes: DEFAULT_TEST_SCOPES,
      git: {
        authMode: 'github-oauth',
        repoUrl: server.repoUrl('ipc-writer/existing-vault'),
        username: 'ipc-writer',
        allowInsecureHttp: true,
        allowPublicRepo: false,
      },
    });
    expect(saveRes).toMatchObject({
      ok: true,
      action: 'save-config',
      settings: { backend: 'git' },
    });

    // git-oauth-start -> git-oauth-poll (authorized)
    const oauthToken = 'gho_IpcOAuthSecretToken12345';
    server.enqueueOAuthTokenResponses([
      { error: 'authorization_pending' },
      { access_token: oauthToken, token_type: 'bearer', scope: 'repo' },
    ]);
    const startRes = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'git-oauth-start',
    });
    expect(startRes).toMatchObject({ ok: true, action: 'git-oauth-start' });
    const started = (startRes as { ok: true; oauth: CloudSyncGitOAuthStartResult }).oauth;
    expect(JSON.stringify(startRes)).not.toContain('device_code');
    assertNoGitSecretLeakInDto(startRes);

    const poll1 = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'git-oauth-poll',
      sessionId: started.sessionId,
    });
    expect(poll1).toMatchObject({
      ok: true,
      action: 'git-oauth-poll',
      oauth: { status: 'pending' },
    });

    const poll2 = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'git-oauth-poll',
      sessionId: started.sessionId,
    });
    expect(poll2).toMatchObject({
      ok: true,
      action: 'git-oauth-poll',
      oauth: { status: 'authorized', accountLogin: 'ipc-writer' },
    });
    expect(JSON.stringify(poll2)).not.toContain(oauthToken);
    assertNoGitSecretLeakInDto(poll2, { knownSecrets: [oauthToken] });

    // git-verify-repo
    const verifyRes = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'git-verify-repo',
      repoUrl: server.repoUrl('ipc-writer/existing-vault'),
    });
    expect(verifyRes).toMatchObject({
      ok: true,
      action: 'git-verify-repo',
      repo: { exists: true, visibility: 'private' },
    });

    // git-create-private-repo
    const createRes = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'git-create-private-repo',
      repoName: 'ipc-created-vault',
      description: 'Created over IPC',
    });
    expect(createRes).toMatchObject({
      ok: true,
      action: 'git-create-private-repo',
      repo: { isPrivate: true, fullName: 'ipc-writer/ipc-created-vault' },
    });
    expect(JSON.stringify(createRes)).not.toContain(oauthToken);

    // git-oauth-cancel
    const sCancel = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'git-oauth-start',
    });
    const cancelId = (sCancel as { ok: true; oauth: CloudSyncGitOAuthStartResult }).oauth.sessionId;
    const cancelRes = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'git-oauth-cancel',
      sessionId: cancelId,
    });
    expect(cancelRes).toMatchObject({
      ok: true,
      action: 'git-oauth-cancel',
      oauth: { cancelled: true },
    });

    // set-policy with customGitRepoUrl and customGitBranch
    const policyRes = await mockIpc.invoke(projectCommand, ev, {
      action: 'set-policy',
      projectPath: bookDir,
      enabled: true,
      customGitRepoUrl: server.repoUrl('ipc-writer/ipc-created-vault'),
      customGitBranch: 'book/custom-branch',
    });
    expect(policyRes).toMatchObject({
      ok: true,
      action: 'set-policy',
      status: {
        customGitRepoUrl: server.repoUrl('ipc-writer/ipc-created-vault'),
        customGitBranch: 'book/custom-branch',
      },
    });

    // dispose() clears remaining main-process OAuth session
    const sDispose = await mockIpc.invoke<CloudSyncSettingsCommandResult>(settingsCommand, ev, {
      action: 'git-oauth-start',
    });
    const disposeId = (sDispose as { ok: true; oauth: CloudSyncGitOAuthStartResult }).oauth
      .sessionId;
    wiring.dispose();
    const afterDispose = await dev.engine.pollGitOAuth({
      action: 'git-oauth-poll',
      sessionId: disposeId,
    });
    expect((afterDispose as CloudSyncGitOAuthPollResult<CloudSyncSettingsDto>).status).toBe(
      'cancelled',
    );
  });

  it('redacts Git tokens in error messages and fails closed when adapter DTO leaks sensitive keys or token patterns', async () => {
    const mockIpc = createMockIpc();
    const ev = makeEvent();
    const baseEngine: CloudSyncEngineIpcAdapter = {
      getSettings: vi.fn(),
      saveConfig: vi.fn(),
      disconnectBackend: vi.fn(),
      testConnection: vi.fn(),
      listRemoteProjects: vi.fn(),
      syncGlobalNow: vi.fn(),
      cloneRemoteProject: vi.fn(),
      getProjectStatus: vi.fn(),
      setProjectPolicy: vi.fn(),
      listProjectConflicts: vi.fn(() => []),
      listProjectSnapshots: vi.fn(async () => []),
      syncProject: vi.fn(),
      createProjectSnapshot: vi.fn(),
      restoreProjectSnapshot: vi.fn(),
      deleteProjectSnapshot: vi.fn(),
      pruneProjectSnapshots: vi.fn(),
      resolveProjectConflict: vi.fn(),
      subscribeEvents: vi.fn(() => () => undefined),
      verifyGitRepo: vi.fn(),
      startGitOAuth: vi.fn(),
    };
    const registrar = registerCloudSyncIpc(baseEngine, { registrarDefaults: { ipc: mockIpc.ipc } });
    disposers.push(() => registrar.dispose());

    // Error message token redaction
    vi.mocked(baseEngine.verifyGitRepo!).mockRejectedValueOnce(
      new CloudSyncError('auth-failed', 'Rejected ghp_LeakedErrorToken123456 on repo'),
    );
    const errRes = await mockIpc.invoke<{ ok: false; errorCode: string; errorMessage: string }>(
      CLOUD_SYNC_CHANNELS.settingsCommand,
      ev,
      { action: 'git-verify-repo', repoUrl: 'https://github.com/a/b.git' },
    );
    expect(errRes.ok).toBe(false);
    expect(errRes.errorCode).toBe('auth-failed');
    expect(errRes.errorMessage).not.toContain('ghp_LeakedErrorToken123456');
    expect(errRes.errorMessage).toContain('[REDACTED]');

    // Sensitive key leak fails closed
    vi.mocked(baseEngine.startGitOAuth!).mockResolvedValueOnce({
      sessionId: 's1',
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      expiresAt: '2026-12-20T05:00:00.000Z',
      intervalSec: 5,
      device_code: 'should-never-escape',
    } as unknown as CloudSyncGitOAuthStartResult);
    await expect(
      mockIpc.invoke(CLOUD_SYNC_CHANNELS.settingsCommand, ev, { action: 'git-oauth-start' }),
    ).rejects.toThrow();

    // Token pattern leak in ordinary string field fails closed
    for (const pat of ['ghp_abcdefghijklmno', 'github_pat_ABCDEFGHIJ12345', 'glpat-xyz123456789']) {
      vi.mocked(baseEngine.getSettings).mockReturnValueOnce({
        enabled: true,
        backend: 'git',
        deviceId: 'd1',
        deviceName: `leak-${pat}`,
        autoSync: true,
        dailyAutoSnapshot: false,
        snapshotRetentionCount: 10,
        s3: {
          endpoint: '',
          region: 'auto',
          bucket: '',
          prefix: '',
          forcePathStyle: true,
          allowInsecureHttp: false,
          hasStoredSecret: false,
          endpointClass: 'public-cloud',
        },
        globalScopes: DEFAULT_TEST_SCOPES,
      });
      await expect(
        mockIpc.invoke(CLOUD_SYNC_CHANNELS.settingsRead, ev, { action: 'get-status' }),
      ).rejects.toThrow();
    }
  });
});
