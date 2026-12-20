import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CloudSyncSettingsCommand,
  CloudSyncSettingsDto,
  CloudSyncSettingsReadRequest,
} from '@closure/shared-contracts';
import { CloudSyncSettingsPage } from '../src/features/cloud-sync/CloudSyncSettingsPage';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function makeSettings(overrides: Partial<CloudSyncSettingsDto> = {}): CloudSyncSettingsDto {
  return {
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
    globalScopes: {
      preferences: true,
      presetHub: true,
      taskModels: true,
      authorHindsight: false,
      tavernCompat: false,
    },
    ...overrides,
  };
}

describe('CloudSyncSettingsPage', () => {
  const cloudSyncRead = vi.fn();
  const cloudSyncCommand = vi.fn();
  const onCloudSyncEvent = vi.fn(() => () => {});

  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    useAppStore.setState({ resolvedLocale: 'zh-CN' });
    cloudSyncRead.mockReset();
    cloudSyncCommand.mockReset();
    onCloudSyncEvent.mockReset();
    onCloudSyncEvent.mockReturnValue(() => {});

    cloudSyncRead.mockImplementation(async (req: CloudSyncSettingsReadRequest) => {
      if (req.action === 'get-status') {
        return { ok: true as const, action: 'get-status' as const, settings: makeSettings() };
      }
      return {
        ok: true as const,
        action: 'list-remote-projects' as const,
        projects: [
          {
            syncId: 'sync-book-1',
            title: '星海长卷',
            headId: 'head-1',
            updatedAt: '2026-12-20T02:00:00.000Z',
            deviceName: 'Studio-PC',
            fileCount: 12,
            totalBytes: 2048,
            localModelOnly: false,
          },
          {
            syncId: 'sync-local-2',
            title: '私密手稿',
            headId: 'head-2',
            updatedAt: '2026-12-20T02:05:00.000Z',
            deviceName: 'Laptop',
            fileCount: 8,
            totalBytes: 1024,
            localModelOnly: true,
          },
        ],
      };
    });

    cloudSyncCommand.mockImplementation(async (cmd: CloudSyncSettingsCommand) => {
      if (cmd.action === 'save-config') {
        return {
          ok: true as const,
          action: 'save-config' as const,
          settings: makeSettings({
            enabled: cmd.enabled,
            autoSync: cmd.autoSync,
            dailyAutoSnapshot: cmd.dailyAutoSnapshot,
            snapshotRetentionCount: cmd.snapshotRetentionCount,
            s3: {
              ...makeSettings().s3,
              endpoint: cmd.s3.endpoint,
              bucket: cmd.s3.bucket,
              hasStoredSecret: !cmd.authInput?.clearStored,
            },
          }),
        };
      }
      if (cmd.action === 'test-connection') {
        return {
          ok: true as const,
          action: 'test-connection' as const,
          test: { ok: true, latencyMs: 42, endpointClass: 'public-cloud' as const },
        };
      }
      if (cmd.action === 'sync-global-now') {
        return {
          ok: true as const,
          action: 'sync-global-now' as const,
          sync: {
            ok: true,
            direction: 'auto' as const,
            updatedAt: '2026-12-20T03:00:00.000Z',
            pushedScopes: ['preferences'],
            pulledScopes: [],
          },
        };
      }
      if (cmd.action === 'clone-remote-project') {
        return {
          ok: true as const,
          action: 'clone-remote-project' as const,
          clone: { ok: true, syncId: cmd.syncId, projectPath: '/tmp/cloned', projectId: '10002' },
        };
      }
      return {
        ok: true as const,
        action: 'disconnect-backend' as const,
        settings: makeSettings({
          enabled: false,
          s3: { ...makeSettings().s3, hasStoredSecret: false },
        }),
      };
    });

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      settings: { cloudSyncRead, cloudSyncCommand, onCloudSyncEvent },
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('loads settings, shows masked credential hint, saves config, and clears secret input', async () => {
    render(<CloudSyncSettingsPage t={t} />);
    await screen.findByTestId('cloud-sync-settings-page');
    expect(screen.getByText(/AKIA\*\*\*\*99/)).toBeTruthy();

    fireEvent.change(screen.getByTestId('cloud-sync-bucket-input'), {
      target: { value: 'new-bucket' },
    });
    const secretInput = screen.getByTestId('cloud-sync-secret-key-input') as HTMLInputElement;
    fireEvent.change(secretInput, { target: { value: 'super-secret' } });
    fireEvent.click(screen.getByTestId('cloud-sync-save-btn'));

    await screen.findByTestId('cloud-sync-save-notice');
    expect(cloudSyncCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'save-config',
        s3: expect.objectContaining({ bucket: 'new-bucket' }),
        authInput: { secretAccessKey: 'super-secret' },
      }),
    );
    expect(secretInput.value).toBe('');
  });

  it('tests connection and runs global sync', async () => {
    render(<CloudSyncSettingsPage t={t} />);
    await screen.findByTestId('cloud-sync-settings-page');

    fireEvent.click(screen.getByTestId('cloud-sync-test-btn'));
    const result = await screen.findByTestId('cloud-sync-test-result');
    expect(result.textContent).toContain('42 ms');

    fireEvent.click(screen.getByTestId('cloud-sync-global-sync-btn'));
    await waitFor(() => {
      expect(cloudSyncCommand).toHaveBeenCalledWith({
        action: 'sync-global-now',
        direction: 'auto',
      });
    });
  });

  it('loads remote projects and requires confirm dialog for localModelOnly on public cloud', async () => {
    render(<CloudSyncSettingsPage t={t} />);
    await screen.findByTestId('cloud-sync-settings-page');

    fireEvent.click(screen.getByTestId('cloud-sync-load-remote-btn'));
    await screen.findByTestId('cloud-sync-remote-project-sync-book-1');

    fireEvent.click(screen.getByTestId('cloud-sync-clone-btn-sync-book-1'));
    await waitFor(() => {
      expect(cloudSyncCommand).toHaveBeenCalledWith({
        action: 'clone-remote-project',
        syncId: 'sync-book-1',
        allowLocalModelOnlyPublicCloud: false,
      });
    });

    fireEvent.click(screen.getByTestId('cloud-sync-clone-btn-sync-local-2'));
    const confirmBtn = await screen.findByRole('button', {
      name: t('cloudSync.localOnly.confirmAction'),
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(cloudSyncCommand).toHaveBeenCalledWith({
        action: 'clone-remote-project',
        syncId: 'sync-local-2',
        allowLocalModelOnlyPublicCloud: true,
        confirmToken: 'ALLOW_LOCAL_ONLY_PUBLIC_CLOUD',
      });
    });
  });

  it('resets draft switch and auth inputs after disconnect-backend succeeds', async () => {
    render(<CloudSyncSettingsPage t={t} />);
    await screen.findByTestId('cloud-sync-settings-page');

    const enableSwitch = screen.getByTestId('cloud-sync-global-enable-switch') as HTMLInputElement;
    expect(enableSwitch.checked).toBe(true);

    // Dirty the draft form and auth inputs before disconnecting.
    fireEvent.change(screen.getByTestId('cloud-sync-bucket-input'), {
      target: { value: 'dirty-bucket' },
    });
    const secretInput = screen.getByTestId('cloud-sync-secret-key-input') as HTMLInputElement;
    fireEvent.change(secretInput, { target: { value: 'unsaved-secret' } });
    expect(secretInput.value).toBe('unsaved-secret');

    fireEvent.click(screen.getByTestId('cloud-sync-disconnect-btn'));

    await waitFor(() => {
      expect(cloudSyncCommand).toHaveBeenCalledWith({
        action: 'disconnect-backend',
        backend: 's3',
        clearStoredAuth: true,
      });
      expect(enableSwitch.checked).toBe(false);
    });
    expect(secretInput.value).toBe('');
    expect(screen.queryByTestId('cloud-sync-disconnect-btn')).toBeNull();
  });
});
