import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CloudSyncSettingsCommand,
  CloudSyncSettingsCommandResult,
  CloudSyncSettingsDto,
  CloudSyncSettingsReadRequest,
  ProjectCloudSyncStatusDto,
} from '@closure/shared-contracts';
import { CloudSyncSettingsPage } from '../src/features/cloud-sync/CloudSyncSettingsPage';
import { TimelineCloudSyncSection } from '../src/features/cloud-sync/TimelineCloudSyncSection';
import { openCloudSyncExternalUrl } from '../src/shared/api/cloudSync';
import { Dialog, DialogSurface } from '../src/shared/components/fluent';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const change = (id: string, value: string) =>
  fireEvent.change(screen.getByTestId(id), { target: { value } });
const inputVal = (id: string) => (screen.getByTestId(id) as HTMLInputElement).value;
const flush = () => act(async () => void (await Promise.resolve()));
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const oauthStartOk = (sessionId: string, userCode = 'ABCD-1234') => ({
  ok: true as const,
  action: 'git-oauth-start' as const,
  oauth: {
    sessionId,
    userCode,
    verificationUri: 'https://github.com/login/device',
    expiresAt: '2026-12-20T14:00:00.000Z',
    intervalSec: 1,
  },
});
const oauthCancelOk = {
  ok: true as const,
  action: 'git-oauth-cancel' as const,
  oauth: { cancelled: true },
};

const makeSettings = (overrides: Partial<CloudSyncSettingsDto> = {}): CloudSyncSettingsDto => ({
  enabled: true,
  backend: 's3',
  deviceId: 'dev-1',
  deviceName: 'MacBook-Pro',
  autoSync: true,
  dailyAutoSnapshot: true,
  snapshotRetentionCount: 30,
  s3: {
    endpoint: 'https://s3.example.com',
    region: 'auto',
    bucket: 'closure-sync',
    prefix: 'vault/',
    forcePathStyle: false,
    allowInsecureHttp: false,
    hasStoredSecret: true,
    accessKeyIdHint: 'AKIA****99',
    endpointClass: 'public-cloud',
  },
  git: {
    authMode: 'github-oauth',
    repoUrl: 'https://github.com/alice/closure-vault.git',
    username: '',
    oauthClientId: 'Iv1.test',
    accountLogin: 'alice',
    allowInsecureHttp: false,
    allowPublicRepo: false,
    hasStoredToken: true,
    tokenHint: 'gho_****xy',
    endpointClass: 'public-cloud',
  },
  globalScopes: {
    preferences: true,
    presetHub: true,
    taskModels: true,
    authorHindsight: false,
    tavernCompat: false,
  },
  ...overrides,
});

const makeProjectStatus = (
  overrides: Partial<ProjectCloudSyncStatusDto> = {},
): ProjectCloudSyncStatusDto => ({
  projectPath: '/books/novel-git',
  eligible: true,
  syncId: 'sync-git-1',
  state: 'idle',
  enabled: true,
  autoSync: true,
  includeHindsight: true,
  includeSwipes: true,
  localModelOnly: false,
  activeBackend: 'git',
  gitBranch: 'book/novel-syncgit1',
  endpointClass: 'private-lan',
  publicCloudBlocked: false,
  publicCloudOverrideGranted: false,
  pendingLocalChanges: 0,
  unresolvedConflictCount: 0,
  ...overrides,
});

describe('CloudSyncSettingsPage dual-backend Git / GitHub UI', () => {
  const cloudSyncRead = vi.fn();
  const cloudSyncCommand = vi.fn();
  const onCloudSyncEvent = vi.fn(() => () => {});
  const openExternal = vi.fn();
  const writeText = vi.fn().mockResolvedValue(undefined);
  const saveOk = (overrides?: Partial<CloudSyncSettingsDto>) => ({
    ok: true as const,
    action: 'save-config' as const,
    settings: makeSettings(overrides),
  });
  const expectCancel = (sessionId: string) =>
    expect(cloudSyncCommand).toHaveBeenCalledWith({ action: 'git-oauth-cancel', sessionId });

  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    useAppStore.setState({ resolvedLocale: 'zh-CN' });
    cloudSyncRead.mockReset();
    cloudSyncCommand.mockReset();
    onCloudSyncEvent.mockReset().mockReturnValue(() => {});
    openExternal.mockReset();
    writeText.mockClear();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    cloudSyncRead.mockImplementation(async (req: CloudSyncSettingsReadRequest) =>
      req.action === 'get-status'
        ? { ok: true as const, action: 'get-status' as const, settings: makeSettings() }
        : { ok: true as const, action: 'list-remote-projects' as const, projects: [] },
    );
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      settings: { cloudSyncRead, cloudSyncCommand, onCloudSyncEvent },
      system: { openExternal },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('switches between S3 and Git tabs without clearing unsaved drafts or stored hints', async () => {
    render(<CloudSyncSettingsPage t={t} />);
    await screen.findByTestId('cloud-sync-settings-page');
    expect(screen.getByText(/AKIA\*\*\*\*99/)).toBeTruthy();

    change('cloud-sync-bucket-input', 'kept-bucket');
    click('cloud-sync-tab-git');
    await screen.findByTestId('cloud-sync-git-auth-mode');
    expect(screen.getByText(/gho_\*\*\*\*xy/)).toBeTruthy();
    expect(screen.getByTestId('cloud-sync-git-account-badge').textContent).toContain('@alice');

    click('cloud-sync-tab-s3');
    expect(inputVal('cloud-sync-bucket-input')).toBe('kept-bucket');
    expect(screen.getByText(/AKIA\*\*\*\*99/)).toBeTruthy();
  });

  it('switches all 3 Git auth modes and creates a private repo backfilling repoUrl', async () => {
    cloudSyncCommand.mockImplementation(async (cmd: CloudSyncSettingsCommand) =>
      cmd.action === 'git-create-private-repo'
        ? {
            ok: true as const,
            action: 'git-create-private-repo' as const,
            repo: {
              repoUrl: 'https://github.com/alice/my-secret-vault.git',
              fullName: 'alice/my-secret-vault',
              isPrivate: true as const,
            },
          }
        : saveOk(),
    );

    render(<CloudSyncSettingsPage t={t} />);
    await screen.findByTestId('cloud-sync-settings-page');
    click('cloud-sync-tab-git');
    click('cloud-sync-git-mode-pat');
    await screen.findByTestId('cloud-sync-git-token-input');
    expect(screen.queryByTestId('cloud-sync-git-username-input')).toBeNull();

    change('cloud-sync-git-new-repo-name-input', 'my-secret-vault');
    click('cloud-sync-git-create-repo-btn');
    await waitFor(() =>
      expect(cloudSyncCommand).toHaveBeenCalledWith({
        action: 'git-create-private-repo',
        repoName: 'my-secret-vault',
      }),
    );
    expect(inputVal('cloud-sync-git-repo-url-input')).toBe(
      'https://github.com/alice/my-secret-vault.git',
    );
    expect(screen.getByTestId('cloud-sync-git-private-ok')).toBeTruthy();

    click('cloud-sync-git-mode-https');
    await screen.findByTestId('cloud-sync-git-username-input');
    expect(screen.getByTestId('cloud-sync-git-insecure-http-switch')).toBeTruthy();
    expect(screen.queryByTestId('cloud-sync-git-create-repo-btn')).toBeNull();
  });

  it('runs Device Flow start, copy, safe openExternal, chained polling, and cancel', async () => {
    vi.useFakeTimers();
    let pollCount = 0;
    cloudSyncCommand.mockImplementation(async (cmd: CloudSyncSettingsCommand) => {
      if (cmd.action === 'git-oauth-start') return oauthStartOk('sess-1');
      if (cmd.action === 'git-oauth-poll') {
        pollCount += 1;
        const oauth =
          pollCount === 1
            ? { status: 'slow-down' as const, intervalSec: 2 }
            : {
                status: 'authorized' as const,
                intervalSec: 2,
                accountLogin: 'bob-writer',
                settings: makeSettings({
                  backend: 'git',
                  git: { ...makeSettings().git!, accountLogin: 'bob-writer' },
                }),
              };
        return { ok: true as const, action: 'git-oauth-poll' as const, oauth };
      }
      return cmd.action === 'git-oauth-cancel' ? oauthCancelOk : saveOk();
    });

    render(<CloudSyncSettingsPage t={t} />);
    await flush();
    click('cloud-sync-tab-git');
    click('cloud-sync-git-oauth-start-btn');
    await flush();
    expect(screen.getByTestId('cloud-sync-git-oauth-code').textContent).toBe('ABCD-1234');

    click('cloud-sync-git-oauth-copy-btn');
    await flush();
    expect(writeText).toHaveBeenCalledWith('ABCD-1234');

    click('cloud-sync-git-oauth-open-btn');
    expect(openExternal).toHaveBeenCalledWith('https://github.com/login/device');
    expect(openCloudSyncExternalUrl('https://evil.example.com/login')).toBe(false);
    expect(openExternal).toHaveBeenCalledTimes(1);

    await advance(1000);
    expect(pollCount).toBe(1);
    await advance(2000);
    expect(pollCount).toBe(2);
    expect(screen.getByTestId('cloud-sync-git-oauth-success').textContent).toContain('@bob-writer');

    click('cloud-sync-git-oauth-start-btn');
    await flush();
    click('cloud-sync-git-oauth-cancel-btn');
    await flush();
    expectCancel('sess-1');
    expect(screen.queryByTestId('cloud-sync-git-oauth-panel')).toBeNull();
  });

  it('cancels OAuth on mode/tab switch and guards late start resolution', async () => {
    vi.useFakeTimers();
    let resolveLate: ((res: CloudSyncSettingsCommandResult) => void) | null = null;
    let calls = 0;
    cloudSyncCommand.mockImplementation((cmd: CloudSyncSettingsCommand) => {
      if (cmd.action === 'git-oauth-start') {
        calls += 1;
        return calls === 1
          ? Promise.resolve(oauthStartOk('sess-mode', 'MODE-1111'))
          : new Promise<CloudSyncSettingsCommandResult>((r) => {
              resolveLate = r;
            });
      }
      return Promise.resolve(cmd.action === 'git-oauth-cancel' ? oauthCancelOk : saveOk());
    });

    render(<CloudSyncSettingsPage t={t} />);
    await flush();
    click('cloud-sync-tab-git');
    click('cloud-sync-git-oauth-start-btn');
    await flush();
    click('cloud-sync-git-mode-pat');
    expectCancel('sess-mode');

    click('cloud-sync-git-mode-oauth');
    click('cloud-sync-git-oauth-start-btn');
    click('cloud-sync-tab-s3');
    resolveLate?.(oauthStartOk('sess-late', 'LATE-0001'));
    await flush();
    expectCancel('sess-late');
    await advance(2000);
    expect(cloudSyncCommand).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'git-oauth-poll' }),
    );
  });

  it('warns on real repo-not-private failure, confirms in nested dialog, and sends allowPublicRepo=false on disable', async () => {
    cloudSyncCommand.mockImplementation(async (cmd: CloudSyncSettingsCommand) => {
      if (cmd.action === 'test-connection') {
        return {
          ok: false as const,
          errorCode: 'repo-not-private' as const,
          errorMessage: 'Public GitHub repository requires explicit confirmation',
        };
      }
      const gitSave = cmd.action === 'save-config' ? cmd : undefined;
      return saveOk({
        backend: 'git',
        git: {
          ...makeSettings().git!,
          authMode: gitSave?.git?.authMode ?? 'generic-https',
          allowPublicRepo: Boolean(gitSave?.allowPublicRepo),
        },
      });
    });

    render(
      <Dialog open>
        <DialogSurface aria-label="Settings shell">
          <CloudSyncSettingsPage t={t} />
        </DialogSurface>
      </Dialog>,
    );
    await screen.findByTestId('cloud-sync-settings-page');
    click('cloud-sync-tab-git');
    click('cloud-sync-git-mode-https');

    click('cloud-sync-test-btn');
    await screen.findByTestId('cloud-sync-git-public-warn');
    expect(screen.getByTestId('cloud-sync-test-result')).toBeTruthy();

    click('cloud-sync-git-allow-public-switch');
    await screen.findByTestId('cloud-sync-public-git-repo-dialog');
    const backdrops = [...document.querySelectorAll('.fui-DialogSurface__backdrop')];
    expect(backdrops.at(-1)?.className).not.toContain('f1c21dwh');
    click('cloud-sync-public-git-repo-confirm-btn');

    click('cloud-sync-save-btn');
    await waitFor(() =>
      expect(cloudSyncCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'save-config',
          backend: 'git',
          allowPublicRepo: true,
          publicRepoConfirmToken: 'ALLOW_PUBLIC_GIT_REPO',
          git: expect.objectContaining({
            allowPublicRepo: true,
            publicRepoConfirmToken: 'ALLOW_PUBLIC_GIT_REPO',
          }),
        }),
      ),
    );

    click('cloud-sync-git-allow-public-switch');
    click('cloud-sync-save-btn');
    await waitFor(() => {
      const last = cloudSyncCommand.mock.calls
        .map((c) => c[0] as CloudSyncSettingsCommand)
        .filter((c) => c.action === 'save-config')
        .at(-1);
      expect(last).toMatchObject({
        action: 'save-config',
        backend: 'git',
        allowPublicRepo: false,
        git: expect.objectContaining({ allowPublicRepo: false }),
      });
      expect(last).not.toHaveProperty('publicRepoConfirmToken');
    });
  });
});

describe('TimelineGitRepoOverride in TimelineCloudSyncSection', () => {
  afterEach(() => cleanup());
  const timelineProps = (onExecuteCommand: ReturnType<typeof vi.fn>) => ({
    projectPath: '/books/novel-git',
    isSandboxShowcase: false,
    snapshots: [],
    conflicts: [],
    loading: false,
    busyAction: null,
    error: null,
    locale: 'zh-CN',
    onExecuteCommand,
    onOpenConflicts: vi.fn(),
    t,
  });

  it('hides override on S3 and collapses/expands/clears on Git with localModelOnly confirm', async () => {
    const onExecuteCommand = vi.fn().mockResolvedValue({ ok: true });
    const base = timelineProps(onExecuteCommand);
    const { rerender } = render(
      <TimelineCloudSyncSection {...base} status={makeProjectStatus({ activeBackend: 's3' })} />,
    );
    expect(screen.queryByTestId('timeline-git-repo-override')).toBeNull();

    rerender(
      <TimelineCloudSyncSection
        {...base}
        status={makeProjectStatus({
          localModelOnly: true,
          customGitRepoUrl: 'http://192.168.1.10/u/book.git',
          customGitBranch: 'draft',
        })}
      />,
    );
    expect(screen.getByTestId('timeline-git-repo-badge').textContent).toBe('draft');
    expect(screen.queryByTestId('timeline-git-repo-form')).toBeNull();

    click('timeline-git-repo-toggle');
    await screen.findByTestId('timeline-git-repo-url-input');
    change('timeline-git-repo-url-input', 'https://github.com/alice/public-book.git');
    click('timeline-git-repo-save-btn');

    await screen.findByTestId('cloud-sync-local-only-dialog');
    expect(onExecuteCommand).not.toHaveBeenCalled();
    click('cloud-sync-local-only-confirm-btn');
    expect(onExecuteCommand).toHaveBeenCalledWith({
      action: 'set-policy',
      projectPath: '/books/novel-git',
      customGitRepoUrl: 'https://github.com/alice/public-book.git',
      customGitBranch: 'draft',
      allowLocalModelOnlyPublicCloud: true,
      confirmToken: 'ALLOW_LOCAL_ONLY_PUBLIC_CLOUD',
    });

    click('timeline-git-repo-clear-btn');
    expect(onExecuteCommand).toHaveBeenLastCalledWith({
      action: 'set-policy',
      projectPath: '/books/novel-git',
      customGitRepoUrl: null,
      customGitBranch: null,
    });
  });

  it('disables snapshot restore when public-cloud blocked and clears pending override on cancel', async () => {
    const onExecuteCommand = vi.fn().mockResolvedValue({ ok: true });
    render(
      <TimelineCloudSyncSection
        {...timelineProps(onExecuteCommand)}
        status={makeProjectStatus({
          localModelOnly: true,
          endpointClass: 'public-cloud',
          publicCloudBlocked: true,
          customGitRepoUrl: 'http://192.168.1.10/u/book.git',
          customGitBranch: 'draft',
        })}
        snapshots={[
          {
            snapshotId: 'snap-1',
            syncId: 'sync-git-1',
            createdAt: '2026-12-20T05:00:00.000Z',
            trigger: 'manual',
            deviceName: 'Studio',
            fileCount: 3,
            totalBytes: 512,
          },
        ]}
      />,
    );

    click('timeline-cloud-sync-snapshots-toggle');
    expect(screen.getByTestId('timeline-cloud-sync-restore-snap-1').hasAttribute('disabled')).toBe(
      true,
    );

    click('timeline-git-repo-toggle');
    await screen.findByTestId('timeline-git-repo-url-input');
    change('timeline-git-repo-url-input', 'https://github.com/alice/cancelled-book.git');
    click('timeline-git-repo-save-btn');
    await screen.findByTestId('cloud-sync-local-only-dialog');
    click('cloud-sync-local-only-cancel-btn');

    click('timeline-cloud-sync-override-btn');
    await screen.findByTestId('cloud-sync-local-only-dialog');
    click('cloud-sync-local-only-confirm-btn');
    expect(onExecuteCommand).toHaveBeenCalledWith({
      action: 'set-policy',
      projectPath: '/books/novel-git',
      enabled: true,
      allowLocalModelOnlyPublicCloud: true,
      confirmToken: 'ALLOW_LOCAL_ONLY_PUBLIC_CLOUD',
    });
  });
});
